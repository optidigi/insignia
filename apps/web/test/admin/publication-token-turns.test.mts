import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { after, before, type TestContext, test } from 'node:test';
import { createDurableCore, type DurableCore } from '@insignia/database';
import { build } from 'esbuild';
import { Pool } from 'pg';
import type { createMerchantCatalog } from '../../src/server/admin/merchant-catalog.ts';
import type { createPublicationActivation } from '../../src/server/admin/publication-activation.ts';
import type { createStaffSessions } from '../../src/server/admin/staff-session.ts';

// About 60 publishes a test: the model's Shopify answers at once.
process.env.PUBLICATION_LATENCY_MS = '1';
const { database, firstPublication } = await import('./support/publication-latency.mts');

/** The real staff sessions, publication ports and coordinator; only Shopify is a double. */
let modules: {
  createStaffSessions: typeof createStaffSessions;
  createPublicationActivation: typeof createPublicationActivation;
  createMerchantCatalog: typeof createMerchantCatalog;
};
let core: DurableCore;
before(async () => {
  core = createDurableCore(new Pool({ connectionString: database }));
  const output = new URL('../../.astro/publication-token-turns.mjs', import.meta.url);
  await mkdir(new URL('./', output), { recursive: true });
  await build({
    stdin: {
      contents: `export { createStaffSessions } from './staff-session.ts';
        export { createPublicationActivation } from './publication-activation.ts';
        export { createMerchantCatalog } from './merchant-catalog.ts';`,
      resolveDir: new URL('../../src/server/admin/', import.meta.url).pathname,
    },
    outfile: output.pathname,
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
  });
  modules = await import(output.href);
});
after(() => core.close());

const FIELDS: Record<string, [key: string, type: string]> = {
  InsigniaReadPublicConfig: ['insignia_public_config_v2', 'json'],
  InsigniaReadRegistration: ['insignia_registration_v2', 'single_line_text_field'],
  InsigniaReadPolicy: ['insignia_policy_v2', 'single_line_text_field'],
};

/** A store on which another request of the same staff session (a publish in a second tab) exchanges its online
 * token while the publish's Shopify call number `at` is in flight. As observed, Shopify refuses the older token
 * from the moment it handles the exchange, before it answers. */
async function store(t: TestContext) {
  let accepted = '';
  let exchanges = 0;
  let at = -1;
  const others: Promise<unknown>[] = [];
  const sent: { operation: string; status: number }[] = [];
  const cells = new Map<string, Record<string, unknown>>();
  const composed = Promise.withResolvers<{
    sessions: ReturnType<typeof createStaffSessions>;
    actor: NonNullable<Awaited<ReturnType<ReturnType<typeof createStaffSessions>['authenticate']>>>;
  }>();
  const f = await firstPublication(core, {
    async compose({ shopId, providerShop, appId, clientId, count, products }) {
      const scope = await core.tenants.getActiveAuthorizationScope({ shopId, installationGeneration: '1' });
      assert.ok(scope);
      const shop = scope.shopDomain;
      const state = {
        active: true,
        shopId,
        shopifyShopId: providerShop,
        currentGeneration: '1',
        externalInstallationId: 'gid://shopify/AppInstallation/1',
      };
      const scopes = ['read_products', 'write_products'];
      const sessions = modules.createStaffSessions({
        core: {
          tenants: {
            getManagedInstallationState: async () => state,
            getActiveAuthorizationScope: core.tenants.getActiveAuthorizationScope.bind(core.tenants),
            ensureManagedInstallation: async () => ({ outcome: 'REUSED', state }),
          },
          transactions: { run: (work: (tx: unknown) => unknown) => Promise.resolve(work({})) },
        } as never,
        shopify: {
          verify: async () => ({ shop, staffId: '23', sessionId: 'session', expiresAtMs: Date.now() + 60_000 }),
          exchangeOnline: async () => {
            const accessToken = `token-${++exchanges}`;
            accepted = accessToken;
            await new Promise((resolve) => setTimeout(resolve, 5));
            const expiresAtMs = Date.now() + 3_600_000;
            return { shop, staffId: '23', accessToken, expiresAtMs, appScopes: scopes, userScopes: scopes };
          },
          readInstallation: async () => ({
            shop,
            shopId: `gid://shopify/Shop/${providerShop}`,
            installationId: state.externalInstallationId,
            grantedScopes: scopes,
            ianaTimezone: 'Europe/Amsterdam',
          }),
        } as never,
        enrollUninstall: (async () => {}) as never,
        offlineBootstrap: false,
        logger: { info() {}, warn() {}, error() {} } as never,
      });
      const signIn = () =>
        sessions.authenticate(
          new Request('https://synthetic.example/api/admin', { headers: { Authorization: 'Bearer synthetic' } }),
          { fresh: true },
        );
      t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
        const { query, variables } = JSON.parse(String(init.body));
        const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? 'unknown';
        const call = { operation, status: 200 };
        if (sent.push(call) - 1 === at) others.push(signIn());
        await new Promise((resolve) => setImmediate(resolve));
        if (new Headers(init.headers).get('x-shopify-access-token') !== accepted) {
          call.status = 401;
          return new Response(null, { status: 401 });
        }
        if (operation.startsWith('InsigniaAvailability')) return products(init);
        if (operation === 'InsigniaSetMetafield') {
          await count('metafield write');
          const [{ ownerId, key, type, value, compareDigest }] = variables.metafields;
          assert.equal(cells.get(key)?.compareDigest ?? null, compareDigest);
          cells.set(key, {
            owner: { id: ownerId },
            namespace: `app--${appId}`,
            key,
            type,
            value,
            compareDigest: createHash('sha256').update(value).digest('hex'),
          });
          return Response.json({ data: { metafieldsSet: { metafields: [cells.get(key)], userErrors: [] } } });
        }
        if (operation in FIELDS) {
          await count('metafield read');
          const field = cells.get(FIELDS[operation]![0]) ?? null;
          return Response.json({
            data: variables.productId
              ? { node: { __typename: 'Product', id: variables.productId, field } }
              : { shop: { id: `gid://shopify/Shop/${providerShop}`, field } },
          });
        }
        assert.match(query, /currencyCode/);
        return Response.json({ data: { shop: { currencyCode: 'USD' } } });
      });
      const actor = await signIn();
      assert.ok(actor);
      composed.resolve({ sessions, actor });
      const sha = (digit: string) => digit.repeat(64);
      const functionIdentity = (kind: 'transform' | 'validation') => ({
        functionId: `gid://shopify/ShopifyFunction/${kind === 'transform' ? 1 : 2}`,
        handle: `synthetic-${kind}`,
        apiType: kind === 'transform' ? ('cart_transform' as const) : ('cart_checkout_validation' as const),
        apiVersion: '2026-07',
        inputQuerySha256: sha('b'),
      });
      const artifact = { shopId, installationGeneration: '1', appClientId: clientId };
      const expected = {
        ...artifact,
        schemaVersion: 1 as const,
        sourceCommit: 'd'.repeat(40),
        appVersionRef: 'synthetic-release',
        devPreviewRef: null,
        transform: { ...functionIdentity('transform'), wasmSha256: sha('c') },
        validation: { ...functionIdentity('validation'), wasmSha256: sha('c') },
      };
      const { createServerActivationReadiness } = await import('../../src/server/admin/release-evidence.ts');
      return modules.createPublicationActivation({
        core,
        app: { appId, appClientId: clientId },
        releaseProfile: { name: 'production' } as never,
        sessions,
        authority: { mayWrite: () => true, verify: async () => true } as never,
        readiness: createServerActivationReadiness(
          {
            expectedBuild: { read: async () => expected },
            observeFunctions: async () => ({
              transform: 'present',
              validation: 'present',
              observation: {
                ...artifact,
                observedAt: new Date().toISOString(),
                transform: functionIdentity('transform'),
                validation: functionIdentity('validation'),
              },
            }),
            currentDay: () => 20727,
          },
          {
            read: async () => ({
              version: 'm5-trusted-release-v1',
              recordId: 'synthetic-release-1',
              activeAppVersionRef: 'synthetic-release',
              attestation: {
                ...expected,
                evidenceKind: 'RELEASE_BOUND',
                observedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 25_000).toISOString(),
              },
            }),
          },
        ),
      })(actor);
    },
  });
  /** Runs one request with the other tab's exchange landing on its call number `call`, if any. */
  const run = async (call: number, request: () => Promise<unknown>) => {
    sent.length = 0;
    at = call;
    const result = (await request()) as { state?: string };
    await Promise.all(others.splice(0));
    const writes = sent.filter(({ operation }) => /SetMetafield|Status$/.test(operation)).length;
    // `operations` is sorted: reads sent together can arrive in any order.
    const seen = {
      state: result.state,
      product: f.status(),
      writes,
      refused: sent.filter(({ status }) => status !== 200).map(({ operation }) => operation),
    };
    const order = sent.map(({ operation }) => operation);
    return { seen: { ...seen, operations: order.toSorted() }, order };
  };
  return {
    composed: composed.promise,
    exchanges: () => exchanges,
    run,
    publish: (call = -1) => run(call, async () => (await f.publish('m5-publish-in-turn')).json()),
    takeOff: (call = -1) =>
      run(call, () =>
        f.configs.publish(f.actor(), f.productGid, {
          configId: f.configId,
          draftVersion: '1',
          idempotencyKey: 'm5-take-off-in-turn',
          takeOff: true,
        }),
      ),
  };
}

for (const kind of ['publish', 'takeOff'] as const)
  test(`${kind}: another tab's token exchange landing on any of its Shopify calls refuses and repeats nothing`, {
    skip: !database,
    timeout: 120_000,
  }, async (t) => {
    const attempt = async (call: number) => {
      const s = await store(t);
      if (kind === 'takeOff') await s.publish();
      const before = s.exchanges();
      const result = await s[kind](call);
      assert.equal(s.exchanges() - before, call < 0 ? 0 : 1);
      return result;
    };
    const { seen: alone, order } = await attempt(-1);
    const { operations, ...outcome } = alone;
    // The hold and restore; the shop's config (unchanged by a take-off), registration twice and policy.
    const writes = kind === 'publish' ? 6 : 5;
    assert.deepEqual(outcome, { state: 'ACTIVE', product: 'ACTIVE', writes, refused: [] });
    const kinds = [...new Set(operations)];
    assert.deepEqual(kinds, [
      'InsigniaAvailabilityV3Product',
      'InsigniaAvailabilityV3Status',
      'InsigniaReadPolicy',
      'InsigniaReadPublicConfig',
      'InsigniaReadRegistration',
      'InsigniaSetMetafield',
    ]);
    // Every call of a publish; of a take-off, which takes the same steps, the first and last call of each kind.
    const calls =
      kind === 'publish'
        ? [...order.keys()]
        : kinds.flatMap((operation) => [order.indexOf(operation), order.lastIndexOf(operation)]);
    for (const call of calls)
      assert.deepEqual((await attempt(call)).seen, alone, `exchange on call ${call}, ${order[call]}`);
  });

test('the shop currency a publish reads takes a turn too', { skip: !database }, async (t) => {
  const s = await store(t);
  const { sessions, actor } = await s.composed;
  const catalog = modules.createMerchantCatalog(sessions, {} as never);
  const { seen } = await s.run(0, async () => {
    assert.equal(await catalog.shopCurrency(actor), 'USD');
    return {};
  });
  assert.deepEqual([seen.refused, seen.operations.length, s.exchanges()], [[], 1, 2]);
});
