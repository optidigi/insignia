import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import type { DurableCore } from '@insignia/database';
import type {
  createFunctionOwnershipReconciler,
  createShopifyAvailabilityHoldV3Port,
  TrustedReleaseEvidenceRecord,
} from '@insignia/shopify';
import { abstractFetch, setAbstractFetchFunc } from '@shopify/shopify-api/runtime';
import { build, type Plugin } from 'esbuild';
import { Pool } from 'pg';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import type { createProductionAdminServices } from '../../src/server/admin/production.ts';
import type { createMerchantConfigService } from '../../src/server/merchant-config.ts';
import { uninstallSubscriptionFixture } from '../support/uninstall-subscription.mts';
import { required } from './support/fixtures.mts';
import { expected, store, tenant } from './support/function-store.mts';
import { traceStatements } from './support/statement-trace.mts';

/**
 * What the production admin composition does, step by step: every SQL statement, Shopify call, token exchange,
 * release read and collection, and log line, in order. A change here is a change in cost or behaviour: if it is meant,
 * regenerate the snapshot with `--test-update-snapshots`.
 */
const database = process.env.DATABASE_URL;
const client = 'synthetic-client'; // The app key of support/function-store.mts.
const secret = 'synthetic-trace-secret';
const scopes = ['read_products', 'write_products', 'read_orders', 'read_cart_transforms', 'read_validations'];

type Ports = Parameters<typeof createMerchantConfigService>[0];
type Availability = Parameters<typeof createShopifyAvailabilityHoldV3Port>[0];
type FunctionReads = ReturnType<typeof createFunctionOwnershipReconciler>;
type Hooks = {
  stream: Writable;
  core(core: DurableCore): DurableCore;
  ports(ports: Ports): void;
  publish(): Promise<unknown>;
  availability(options: Availability): void;
  functions(reconciler: FunctionReads): void;
};
/** Wraps the composition's real collaborators at their module boundary; nothing is replaced but publish. */
const observed = (real: string, exports: string): Plugin => ({
  name: `observe ${real}`,
  setup(bundle) {
    const filter = new RegExp(`^${real.replace(/[/.]/g, '\\$&')}$`);
    bundle.onResolve({ filter }, (args) =>
      args.namespace === 'observed' || !args.importer.includes('/server/admin/')
        ? undefined
        : { path: real, namespace: 'observed', pluginData: args.resolveDir },
    );
    bundle.onLoad({ filter, namespace: 'observed' }, (args) => ({
      contents: `import * as real from '${real}'; export * from '${real}'; const hooks = globalThis.productionTrace; ${exports}`,
      resolveDir: args.pluginData as string,
    }));
  },
});
const plugins = [
  observed(
    '@insignia/observability',
    'export const createObservability = () => real.createObservability({ stream: hooks.stream });',
  ),
  observed(
    '@insignia/database',
    'export const createDurableCore = (...args) => hooks.core(real.createDurableCore(...args));',
  ),
  observed(
    '@insignia/shopify',
    'export const createShopifyAvailabilityHoldV3Port = (options) => { hooks.availability(options); return real.createShopifyAvailabilityHoldV3Port(options); }; export const createFunctionOwnershipReconciler = (options) => { const made = real.createFunctionOwnershipReconciler(options); hooks.functions(made); return made; };',
  ),
  observed(
    '../merchant-config.js',
    'export const createMerchantConfigService = (ports) => { hooks.ports(ports); return { ...real.createMerchantConfigService(ports), publish: hooks.publish }; };',
  ),
];

function staffToken(shop: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    iss: `https://${shop}/admin`,
    dest: `https://${shop}`,
    aud: client,
    sub: '23',
    sid: 'synthetic-trace-session',
    iat: now,
    nbf: now - 1,
    exp: now + 3600,
  })}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

/** Function writes by GraphQL operation, answered by the stateful store of support/function-store.mts. */
const FUNCTION_OPERATIONS: Record<string, string> = {
  InsigniaOwnedFunctions: 'function_ownership',
  InsigniaCreateOwnedTransform: 'function_transform_create',
  InsigniaCreateOwnedValidation: 'function_validation_create',
};

async function composition(env: Record<string, string> = {}) {
  const trace: string[] = [];
  const value = randomUUID().replaceAll('-', '');
  const shop = `m${value}.myshopify.com`;
  const shopId = `gid://shopify/Shop/${BigInt(`0x${value.slice(0, 12)}`) + 1n}`;
  const installationId = 'gid://shopify/AppInstallation/31';
  const functions = store();
  functions.clock.now = Date.now();
  /** The stored release record, by the age its observation has, and whether a collection succeeds. */
  const release = {
    observedAt: null as number | null,
    collects: true,
    recordId: 'stored',
    collected: Promise.withResolvers<void>(),
  };
  const seen: {
    ports?: Ports;
    availability?: Availability;
    functions?: FunctionReads;
    publish: () => Promise<unknown>;
  } = {
    publish: async () => ({ kind: 'published' }),
  };
  const hooks: Hooks = {
    stream: new Writable({
      write(chunk: Buffer, _encoding, done) {
        const { level, time: _time, event, ...details } = JSON.parse(chunk.toString());
        delete details.correlationId;
        delete details.durationMs;
        trace.push(
          `log ${{ 30: 'info', 40: 'warn', 50: 'error' }[level as number] ?? level} ${event} ${Object.values(details).join(' ')}`,
        );
        done();
      },
    }),
    core: (core) => ({
      ...core,
      trustedReleaseRecords: {
        async read({ now }) {
          const ahead = Math.round((now.getTime() - Date.now()) / 1000);
          trace.push(`release read${ahead ? ` ${ahead}s ahead` : ''}`);
          if (release.observedAt === null || now.getTime() - release.observedAt > 30_000) return null;
          return {
            record: {
              recordId: release.recordId,
              attestation: {
                observedAt: new Date(release.observedAt).toISOString(),
                expiresAt: new Date(release.observedAt + 30_000).toISOString(),
              },
            },
          } as unknown as TrustedReleaseEvidenceRecord;
        },
      },
    }),
    ports: (ports) => {
      seen.ports = ports;
    },
    publish: () => seen.publish(),
    availability: (options) => {
      seen.availability = options;
    },
    functions: (reconciler) => {
      seen.functions = reconciler;
    },
  };
  (globalThis as unknown as { productionTrace: Hooks }).productionTrace = hooks;

  const output = new URL('../../.astro/production-trace.mjs', import.meta.url);
  await mkdir(new URL('./', output), { recursive: true });
  await build({
    entryPoints: [new URL('../../src/server/admin/production.ts', import.meta.url).pathname],
    outfile: output.pathname,
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
    plugins,
  });
  const module = (await import(`${output.href}?${value}`)) as {
    createProductionAdminServices: typeof createProductionAdminServices;
  };

  const pool = new Pool({ connectionString: required(database) });
  traceStatements(pool, trace);
  const oldFetch = globalThis.fetch;
  const oldSdkFetch = abstractFetch;
  const exchange = (body: string) => {
    const offline = JSON.parse(body).requested_token_type.endsWith('offline-access-token');
    trace.push(`exchange ${offline ? 'offline' : 'online'}`);
    return Response.json({
      access_token: `synthetic-${offline ? 'offline' : 'online'}`,
      expires_in: 3600,
      scope: scopes.join(','),
      ...(offline
        ? { refresh_token: 'synthetic-refresh', refresh_token_expires_in: 86400 }
        : { associated_user_scope: scopes.join(','), associated_user: { id: 23, account_owner: true } }),
    });
  };
  setAbstractFetchFunc(async (_url, init) => exchange(String(init?.body)));
  const lifecycle = uninstallSubscriptionFixture(() => ({ shop, shopId, installationId, appClientId: client }));
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/admin/oauth/access_token')) return exchange(String(init?.body));
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const operation = required(/^(?:query|mutation) (\w+)/.exec(query)?.[1]);
    trace.push(`shopify ${operation}`);
    const enrolled = lifecycle(query, variables);
    if (enrolled) return enrolled;
    const functionOperation = FUNCTION_OPERATIONS[operation];
    if (functionOperation) {
      const answer = await functions.transport.execute({ operation: functionOperation } as never, () => true);
      return Response.json(JSON.parse(JSON.stringify(answer.body).replaceAll(tenant.shopifyShopId, shopId)));
    }
    const product = { id: 'gid://shopify/Product/555', title: 'Shirt', status: 'DRAFT', featuredMedia: null };
    const page = { pageInfo: { hasNextPage: false, endCursor: null } };
    const variants = { nodes: [], ...page };
    const answers: Record<string, unknown> = {
      M5001StaffInstallation: {
        shop: { id: shopId, myshopifyDomain: shop, ianaTimezone: 'America/New_York' },
        currentAppInstallation: { id: installationId, accessScopes: scopes.map((handle) => ({ handle })) },
      },
      M5001Products: { products: { nodes: [{ ...product, variants }], ...page } },
      M5001Product: { product: { ...product, variants, media: { nodes: [], ...page }, options: [], tags: [] } },
      M5001ProductIdentity: { product, shop: { currencyCode: 'USD' } },
      M5001ShopCurrency: { shop: { currencyCode: 'USD' } },
    };
    if (operation in answers) return Response.json({ data: answers[operation] });
    return Response.json({ data: { shop: { id: shopId, field: null }, nodes: [] } });
  };

  const services = module.createProductionAdminServices(
    {
      DATABASE_URL: required(database),
      SHOPIFY_CLIENT_ID: client,
      SHOPIFY_CLIENT_SECRET: secret,
      APP_URL: 'https://synthetic.example',
      INSIGNIA_SHOPIFY_APP_ID: '123',
      INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
      INSIGNIA_STORE_SETUP_ENABLED: '1',
      INSIGNIA_M7_BUYER_ENABLED: '1',
      INSIGNIA_CREDENTIAL_KEY_ID: 'trace',
      INSIGNIA_CREDENTIAL_KEY_BASE64: Buffer.alloc(32, 71).toString('base64'),
      ...env,
    },
    pool,
    undefined,
    undefined,
    undefined,
    {
      async collect(request) {
        const { binding, deadlineMs } = request;
        trace.push(
          `release collect generation ${binding.installationGeneration} epoch ${binding.authorizationEpoch} for ${Math.round((deadlineMs - Date.now()) / 1000)}s`,
        );
        if (release.collects) {
          release.observedAt = Date.now();
          release.recordId = request.requestId;
        }
        release.collected.resolve();
        return {
          requestId: request.requestId,
          recordId: release.recordId,
          state: release.collects ? 'COMPLETE' : 'STOPPED',
        };
      },
    },
    {
      provision: async () => {
        throw new Error('synthetic signer');
      },
    },
  );
  const request = () =>
    new Request('https://synthetic.example/api/admin/products', {
      headers: { Authorization: `Bearer ${staffToken(shop)}` },
    });
  return {
    shopId,
    services,
    request,
    release,
    functions,
    seen,
    ports: () => required(seen.ports),
    trace,
    /** Runs one step and returns what it did; equal consecutive entries are counted. */
    async step(work: () => unknown) {
      trace.length = 0;
      await work();
      const steps: string[] = [];
      let count = 0;
      for (const [index, entry] of trace.entries()) {
        count++;
        if (trace[index + 1] === entry) continue;
        steps.push(count > 1 ? `${entry} x${count}` : entry);
        count = 0;
      }
      return steps;
    },
    async close() {
      globalThis.fetch = oldFetch;
      setAbstractFetchFunc(oldSdkFetch);
      await pool.end();
    },
  };
}

test('the admin composition does the same work, in the same order, with the same log lines', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const f = await composition();
  const done: Record<string, string[]> = {};
  const authenticate = async (options?: Parameters<typeof f.services.authenticate>[1]) =>
    required(await f.services.authenticate(f.request(), options));
  const preparingUntil = async (current: Awaited<ReturnType<typeof authenticate>>) =>
    required(f.services.setupStatus)(current).then((status) => status.storePreparingUntil);
  try {
    let actor: Awaited<ReturnType<typeof authenticate>> | undefined;
    done['authenticate: first request of a new store'] = await f.step(async () => {
      actor = await authenticate();
    });
    done['authenticate: reused grant and installation'] = await f.step(() => authenticate());
    done['authenticate: fresh'] = await f.step(() => authenticate({ fresh: true }));
    done['authenticate: recovery'] = await f.step(async () => authenticate({ recoverFrom: required(actor) }));
    const staff = await authenticate();
    const { prepareDraft, preparePublication, activation, catalog } = f.ports();

    done['technical readiness without a release record'] = await f.step(() =>
      required(f.services.inspectReadiness)(staff),
    );
    done['two draft writes on a new store'] = await f.step(() =>
      Promise.all([required(prepareDraft)(staff), required(prepareDraft)(staff)]),
    );
    done['a later draft write'] = await f.step(() => required(prepareDraft)(staff));
    const readyAt = await preparingUntil(staff);
    assert.ok(Date.parse(readyAt ?? '') > Date.now());

    done['publish while the store is preparing'] = await f.step(async () =>
      assert.deepEqual(await required(preparePublication)(staff), {
        ready: false,
        code: 'STORE_PREPARING',
        readyAt,
        reason: `Your store is getting ready for customization. Publish again after ${readyAt}.`,
      }),
    );
    for (const deployment of [f.functions.state.transform, f.functions.state.validation])
      required(deployment).blockOnFailure = true;
    f.release.collects = false;
    done['publish without a collected release'] = await f.step(async () =>
      assert.deepEqual(await required(preparePublication)(staff), {
        ready: false,
        reason: 'Publication verification is unavailable. Contact support.',
      }),
    );
    assert.equal(await preparingUntil(staff), undefined, 'blocking Functions end the preparing notice');

    f.release.collects = true;
    const stopped = { ready: false, reason: 'Publication preparation is unavailable. Contact support.' };
    done['publish that collects a release, then signs'] = await f.step(async () =>
      assert.deepEqual(await required(preparePublication)(staff), stopped),
    );
    f.release.observedAt = null;
    // Their later signing steps overlap or not, by timing; the Function check and the collection are always shared.
    const concurrent = await f.step(async () =>
      assert.deepEqual(await Promise.all([required(preparePublication)(staff), required(preparePublication)(staff)]), [
        stopped,
        stopped,
      ]),
    );
    for (const shared of ['shopify InsigniaOwnedFunctions', 'release collect'])
      assert.equal(concurrent.filter((entry) => entry.startsWith(shared)).length, 1, shared);

    const other = await authenticate();
    const identity = { shopId: other.tenantShopId, configId: randomUUID(), operationId: randomUUID() };
    const coordinator = required(activation)(other);
    assert.equal(required(activation)(other), coordinator, 'one coordinator per actor');
    const mayWrite = required(required(f.seen.availability).beforeWrite);
    assert.equal(mayWrite(), false, 'no write before this actor verified the release');
    done['advance a publication'] = await f.step(() => coordinator.advance(identity));
    assert.equal(mayWrite(), true);
    const now = Date.now;
    Date.now = () => now() + 31_000;
    try {
      assert.equal(mayWrite(), false, 'no write once the verified release is older than 30 seconds');
    } finally {
      Date.now = now;
    }
    f.release.observedAt = null;
    f.release.collects = false;
    done['advance without a release'] = await f.step(() =>
      assert.rejects(f.ports().publication(other).advance(identity.shopId, identity.configId, identity.operationId), {
        message: 'Publication verification unavailable',
      }),
    );
    assert.equal(mayWrite(), false, 'a failed verification forgets the earlier one');

    f.release.collects = true;
    f.release.observedAt = Date.now() - 18_000;
    f.release.collected = Promise.withResolvers();
    f.seen.publish = async () => {
      await f.release.collected.promise;
      // After collecting, the refresh checks the installation (3 reads), reads the record back and checks again.
      const collected = () => f.trace.findIndex((entry) => entry.startsWith('release collect'));
      while (f.trace.length - collected() - 1 < 7) await new Promise((resolve) => setTimeout(resolve, 5));
      return { kind: 'published' };
    };
    done['background release refresh during a publish'] = await f.step(() =>
      f.services.configs.publish(staff, 'gid://shopify/Product/555', {} as never),
    );

    done['catalog list'] = await f.step(() => f.services.catalog.list(staff, { query: '', cursor: null, limit: 10 }));
    done['catalog product'] = await f.step(() => f.services.catalog.get(staff, 'gid://shopify/Product/555'));
    done['catalog identity'] = await f.step(() => required(catalog.identity)(staff, 'gid://shopify/Product/555'));
    done['shop currency'] = await f.step(() => required(catalog.shopCurrency)(staff));
    done['order names'] = await f.step(() => required(f.services.orderSummaries)(staff, ['gid://shopify/Order/1']));
    done['purchase access and time zone'] = await f.step(async () => {
      await required(f.services.assertPurchaseAccess)(staff);
      assert.equal(await required(f.services.shopTimeZone)(staff), 'America/New_York');
    });
  } finally {
    await f.close();
  }
  t.assert.snapshot(done);
});

test('the first Home view of a new store starts its wait and learns the time; reading it alone does neither', {
  skip: !database,
  timeout: 60_000,
}, async () => {
  const f = await composition();
  try {
    const staff = required(await f.services.authenticate(f.request()));
    const setupStatus = required(f.services.setupStatus);
    assert.equal((await setupStatus(staff)).storePreparingUntil, undefined);
    assert.equal(f.functions.state.transform, null);
    const { storePreparingUntil } = await setupStatus(staff, true);
    assert.ok(Date.parse(storePreparingUntil ?? '') > Date.now());
    assert.equal(required(f.functions.state.transform as { blockOnFailure: boolean } | null).blockOnFailure, false);
    assert.equal((await setupStatus(staff)).storePreparingUntil, storePreparingUntil);
  } finally {
    await f.close();
  }
});

test('a fresh release record needs no Function check, and a publish refreshes nothing when that is off', {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const f = await composition({ INSIGNIA_PUBLICATION_RELEASE_REFRESH: '0', INSIGNIA_M7_BUYER_ENABLED: '0' });
  try {
    const staff = required(await f.services.authenticate(f.request()));
    f.release.observedAt = Date.now();
    const prepareDraft = required(f.ports().prepareDraft);
    const first = await f.step(() => prepareDraft(staff));
    const later = await f.step(() => prepareDraft(staff));
    f.release.observedAt = null;
    const publish = await f.step(() => f.services.configs.publish(staff, 'gid://shopify/Product/555', {} as never));
    t.assert.snapshot({ first, later, publish });
  } finally {
    await f.close();
  }
});

test("another tab's token exchange waits for a publish's Function reads and writes and for capture's product read", {
  skip: !database,
  timeout: 60_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'production-trace-'));
  t.after(() => rm(directory, { recursive: true }));
  const profile = join(directory, 'storage.json');
  await writeFile(profile, JSON.stringify({ accessKeyId: 'synthetic-key', secretAccessKey: 'synthetic-secret' }), {
    mode: 0o600,
  });
  const f = await composition({
    INSIGNIA_M7_BUYER_ENABLED: '0',
    INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED: '1',
    ARTWORK_STORAGE_PROFILE: profile,
    ARTWORK_R2_ENDPOINT: 'http://127.0.0.1:1',
    ARTWORK_R2_BUCKET: 'synthetic-previews',
    ARTWORK_R2_PREFIX: 'synthetic',
  });
  t.after(() => f.close());
  const answer = globalThis.fetch;
  /** Runs `work`, in which another tab signs in afresh while Shopify handles the first `operation`; what followed. */
  const during = async (operation: string, work: () => Promise<unknown>) => {
    let other: Promise<unknown> | undefined;
    const exchanges = () => f.trace.filter((entry) => entry === 'exchange online').length;
    let whileInFlight = -1;
    globalThis.fetch = async (url, init) => {
      const response = await answer(url, init);
      if (other || !new RegExp(`(query|mutation) ${operation}\\b`).test(String(init?.body))) return response;
      const before = exchanges();
      other = f.services.authenticate(f.request(), { fresh: true });
      // Long enough for an exchange that does not wait; one that does is sent after this call is answered.
      for (let waited = 0; waited < 100 && exchanges() === before; waited += 5)
        await new Promise((resolve) => setTimeout(resolve, 5));
      whileInFlight = exchanges() - before;
      return response;
    };
    await work();
    assert.ok(other, `${operation} was sent`);
    await other;
    assert.equal(whileInFlight, 0, `${operation}: no exchange while it is in flight`);
  };
  const staff = required(await f.services.authenticate(f.request()));
  const { prepareDraft, activation, capturePublicationPreviews } = f.ports();
  await during('InsigniaCreateOwnedTransform', async () => required(prepareDraft)(staff));
  assert.ok(f.functions.state.validation, 'the Function setup went on after the exchange');
  await during('InsigniaOwnedFunctions', async () => {
    required(activation)(staff);
    await required(f.seen.functions).read(
      {
        shopId: staff.tenantShopId,
        installationGeneration: staff.installationGeneration,
        appId: '123',
        shopifyShopId: f.shopId,
      },
      expected,
    );
  });
  const image = { revisionId: 'image_1', width: 1, height: 1 };
  // The product has no such image, so the capture stops after its product read.
  await during('M5001Product', () =>
    assert.rejects(
      required(capturePublicationPreviews)(staff, {
        productId: 'gid://shopify/Product/555',
        configId: randomUUID(),
        draftVersion: '1',
        idempotencyKey: 'capture-in-turn',
        draft: { geometry: { views: [{ image, variantImages: [] }] } } as never,
      }),
      { message: 'INVALID_REFERENCE' },
    ),
  );
});
