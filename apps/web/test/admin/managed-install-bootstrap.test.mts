import type { DurableCore } from '@insignia/database';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import type { AdminServices } from '../../src/server/admin/contracts.js';
import { builtHttp, builtProduction } from './support/built-runtime.mts';

type Model = {
  install: string;
  shopId: string;
  domain: string;
  exchangeFailed: boolean;
  providerFailed: boolean;
  providerThrottled: boolean;
  userScopes: string;
  installationReads: number;
  catalogReads: number;
  exchanges: number;
  afterRead: (() => void | Promise<void>) | null;
  /** Like Shopify (#480): a new online exchange revokes the session's previous online token. */
  revokeOnExchange: boolean;
  currentToken: string;
  rejectProductRead: (() => void) | null;
  /** Runs before Shopify checks the token of an Admin GraphQL call (e.g. a concurrent exchange). */
  beforeGraphql: ((query: string) => Promise<void>) | null;
  graphqlCalls: string[];
};
type Fixture = {
  core: DurableCore;
  services: AdminServices;
  model: Model;
  shop: string;
  numericId: string;
  request: () => Request;
  handleAdminRequest: typeof import('../../src/server/admin/http.ts').handleAdminRequest;
};

import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createDurableCore } from '@insignia/database';
import { abstractFetch, setAbstractFetchFunc } from '@shopify/shopify-api/runtime';
import { build } from 'esbuild';
import { Pool } from 'pg';
import { uninstallSubscriptionFixture } from '../support/uninstall-subscription.mts';
import { required } from './support/fixtures.mts';

const database = process.env.DATABASE_URL;
const client = 'synthetic-bootstrap-client';
const secret = 'synthetic-bootstrap-secret';
function staffToken(shop: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://${shop}/admin`,
      dest: `https://${shop}`,
      aud: client,
      sub: '23',
      sid: 'synthetic-bootstrap-session',
      iat: now,
      nbf: now - 1,
      exp: now + 3600,
    }),
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}
async function fixture(run: (fixture: Fixture) => Promise<void>) {
  const output = new URL('../../.astro/m5-managed-bootstrap.mjs', import.meta.url);
  await mkdir(new URL('../../.astro/', import.meta.url), { recursive: true });
  await build({
    stdin: {
      contents:
        "export { createProductionAdminServices } from './production.ts'; export { handleAdminRequest } from './http.ts';",
      resolveDir: new URL('../../src/server/admin/', import.meta.url).pathname,
    },
    outfile: output.pathname,
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
  });
  const { createProductionAdminServices } = await builtProduction(output.href);
  const { handleAdminRequest } = await builtHttp(output.href);
  const pool = new Pool({ connectionString: database });
  const core = createDurableCore(pool);
  const oldFetch = globalThis.fetch;
  const oldSdkFetch = abstractFetch;
  const value = randomUUID().replaceAll('-', '');
  const shop = `m${value}.myshopify.com`;
  const numericId = (BigInt(`0x${value.slice(0, 12)}`) + 1n).toString();
  const model: Model = {
    install: 'gid://shopify/AppInstallation/31',
    shopId: `gid://shopify/Shop/${numericId}`,
    domain: shop,
    exchangeFailed: false,
    providerFailed: false,
    providerThrottled: false,
    userScopes: 'read_products,write_products',
    installationReads: 0,
    catalogReads: 0,
    exchanges: 0,
    afterRead: null,
    revokeOnExchange: false,
    currentToken: '',
    rejectProductRead: null,
    beforeGraphql: null,
    graphqlCalls: [],
  };
  try {
    setAbstractFetchFunc(async (url, init) => {
      model.exchanges++;
      assert.equal(String(url), `https://${shop}/admin/oauth/access_token`);
      assert.equal(JSON.parse(String(init?.body)).client_id, client);
      if (model.exchangeFailed) return Response.json({ error: 'server_error' }, { status: 503 });
      const token = model.revokeOnExchange
        ? `synthetic-bootstrap-online-${model.exchanges}`
        : 'synthetic-bootstrap-online';
      model.currentToken = token;
      return Response.json({
        access_token: token,
        scope: 'read_products,write_products',
        expires_in: 3600,
        associated_user_scope: model.userScopes,
        associated_user: { id: 23 },
      });
    });
    const lifecycle = uninstallSubscriptionFixture(() => ({
      shop: model.domain,
      shopId: model.shopId,
      installationId: model.install,
      appClientId: client,
    }));
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), `https://${shop}/admin/api/2026-10/graphql.json`);
      const { query, variables } = JSON.parse(String(init?.body));
      model.graphqlCalls.push(/^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? 'unknown');
      await model.beforeGraphql?.(query);
      if (model.revokeOnExchange && new Headers(init?.headers).get('X-Shopify-Access-Token') !== model.currentToken)
        return new Response('revoked', { status: 401 });
      const enrolled = lifecycle(query, variables);
      if (enrolled) return enrolled;
      assert.ok(query.startsWith('query '), 'only explicit lifecycle enrollment may mutate in bootstrap');
      if (query.includes('M5001StaffInstallation')) {
        model.installationReads++;
        if (model.providerFailed) return Response.json({ errors: [{ message: 'synthetic secret body' }] });
        if (model.providerThrottled)
          return Response.json({
            errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
            extensions: {
              cost: { requestedQueryCost: 2, throttleStatus: { currentlyAvailable: 0, restoreRate: 100 } },
            },
          });
        const response = Response.json({
          data: {
            shop: { id: model.shopId, myshopifyDomain: model.domain, ianaTimezone: 'America/New_York' },
            currentAppInstallation: {
              id: model.install,
              accessScopes: [{ handle: 'read_products' }, { handle: 'write_products' }],
            },
          },
        });
        await model.afterRead?.();
        return response;
      }
      if (query.includes('InsigniaOwnedFunctions'))
        return Response.json({
          data: {
            shop: { id: model.shopId },
            shopifyFunctions: { nodes: [], pageInfo: { hasNextPage: false } },
            cartTransforms: { nodes: [], pageInfo: { hasNextPage: false } },
            validations: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        });
      if (query.includes('InsigniaReadPublicConfig'))
        return Response.json({ data: { shop: { id: model.shopId, field: null } } });
      if (query.includes('M5001Product(') && model.rejectProductRead) {
        model.catalogReads++;
        model.rejectProductRead();
        return new Response(null, { status: 401 });
      }
      assert.match(query, /M5001Products/);
      model.catalogReads++;
      return Response.json({
        data: {
          products: {
            nodes: [
              {
                id: 'gid://shopify/Product/555',
                title: 'Synthetic bootstrap shirt',
                status: 'DRAFT',
                featuredMedia: null,
                variants: { nodes: [], pageInfo: { hasNextPage: false } },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    };
    const services = createProductionAdminServices(
      {
        DATABASE_URL: database,
        SHOPIFY_CLIENT_ID: client,
        SHOPIFY_CLIENT_SECRET: secret,
        APP_URL: 'https://synthetic.example',
        INSIGNIA_SHOPIFY_APP_ID: '123',
        INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
      },
      pool,
    );
    assert.ok(services);
    const request = () =>
      new Request('https://synthetic.example/api/admin/products?shop=wrong.myshopify.com&installationId=999', {
        headers: { Authorization: `Bearer ${staffToken(shop)}` },
      });
    await run({ core, services, model, shop, numericId, request, handleAdminRequest });
  } finally {
    globalThis.fetch = oldFetch;
    setAbstractFetchFunc(oldSdkFetch);
    await core.close();
  }
}

test(
  'production first verified staff session bootstraps and searches, repeat reuses provider identity',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, numericId, request }) => {
      assert.equal(await core.tenants.getManagedInstallationState(shop), null);
      const actor = await services.authenticate(request());
      assert.ok(actor?.canRead && actor.canEdit);
      assert.equal(actor.shop, shop);
      assert.equal(actor.installationId, model.install);
      const state = await core.tenants.getManagedInstallationState(shop);
      assert.deepEqual(state, {
        shopId: actor.tenantShopId,
        shopDomain: shop,
        shopifyShopId: numericId,
        currentGeneration: '1',
        externalInstallationId: model.install,
        active: true,
      });
      const result = await services.catalog.list(actor, { query: 'shirt', cursor: null, limit: 10 });
      assert.equal(required(result.products[0]).title, 'Synthetic bootstrap shirt');
      // #435: the same staff session reuses its verified grant and the fenced installation observation.
      const reused = await services.authenticate(request());
      assert.equal(required(reused).tenantShopId, actor.tenantShopId);
      assert.equal(model.exchanges, 1);
      assert.equal(model.installationReads, 1);
      model.userScopes = 'read_products';
      // A staff-sensitive (fresh) request exchanges and observes again.
      const again = await services.authenticate(request(), { fresh: true });
      assert.equal(required(again).tenantShopId, actor.tenantShopId);
      assert.equal(required(again).installationGeneration, '1');
      assert.equal(required(again).canRead, true);
      assert.equal(required(again).canEdit, false, 'staff permissions come from this online grant');
      assert.equal(
        required(await services.authenticate(request())).canEdit,
        false,
        'later requests reuse the fresher grant',
      );
      assert.deepEqual(await core.tenants.getManagedInstallationState(shop), state);
      assert.equal(await core.tenants.getShopByDomain('wrong.myshopify.com'), null);
      assert.equal(model.exchanges, 2);
      assert.equal(model.installationReads, 2);
      assert.equal(model.catalogReads, 1);
      const readiness = await required(services.inspectReadiness)(required(again));
      assert.equal(readiness.functions.transform, 'missing');
      assert.equal(readiness.functions.validation, 'missing');
      assert.equal(readiness.trustedRelease, null);
      assert.equal(readiness.signingKeyPresent, false);
      assert.equal(readiness.publicConfigPresent, false);
      assert.equal(readiness.commercialConfigured, false);
      assert.equal(readiness.ianaTimezone, 'America/New_York');
      assert.equal(readiness.installationGeneration, '1');
      assert.doesNotMatch(
        JSON.stringify(readiness),
        /accessToken|staffId|sessionId|synthetic-bootstrap-online|privateEnvelope/,
      );
    }),
);

test(
  'uninstall during the first provider observation fences the bootstrapped generation',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, numericId, request }) => {
      let receipt: Awaited<ReturnType<DurableCore['webhooks']['receive']>> | undefined;
      model.afterRead = async () => {
        receipt = await core.webhooks.receive({
          shopDomain: shop,
          deliveryId: randomUUID(),
          topic: 'app/uninstalled',
          apiVersion: '2026-07',
          triggeredAt: new Date(),
          eventId: randomUUID(),
          name: null,
          rawBody: Buffer.from(JSON.stringify({ id: Number(numericId), myshopify_domain: shop })),
        });
        assert.equal(await core.webhooks.processUninstall(receipt.id), 'unresolved');
      };
      await assert.rejects(services.authenticate(request()), { message: 'Authentication unavailable' });
      assert.equal(await core.webhooks.processUninstall(required(receipt).id), 'unresolved');
      assert.equal(await core.tenants.getManagedInstallationState(shop), null);
      model.afterRead = null;
      model.providerFailed = true;
      await assert.rejects(services.authenticate(request()), { message: 'Authentication unavailable' });
      assert.equal(model.catalogReads, 0);
    }),
);

test(
  '#435: a processed uninstall fences the reused installation observation and grant',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, request }) => {
      const actor = required(await services.authenticate(request()));
      assert.ok(await services.authenticate(request()));
      assert.equal(model.installationReads, 1);
      // The settlement a verified app/uninstalled delivery performs.
      await core.transactions.run((tx) =>
        core.tenants.deactivateCurrent(tx, actor.tenantShopId, actor.installationGeneration),
      );
      assert.equal(required(await core.tenants.getManagedInstallationState(shop)).active, false);
      const exchanges = model.exchanges;
      await assert.rejects(services.authenticate(request()), { message: 'Authentication unavailable' });
      assert.equal(model.installationReads, 2, 'the cached observation is not reused after uninstall');
      assert.equal(model.exchanges, exchanges + 1, 'the reused grant is dropped with it');
    }),
);

test(
  '#480: a fresh exchange that revokes the reused online token does not fail concurrent requests',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ services, model, request }) => {
      model.revokeOnExchange = true;
      assert.ok(await services.authenticate(request()));
      // Session tokens are minted on the real clock: JWT verification reads it through new Date().
      const [first, second, third, billing] = [request(), request(), request(), request()];
      const realNow = Date.now;
      // The installation observation expired; the remembered grant is still reusable.
      Date.now = () => realNow() + 31_000;
      try {
        let fresh: Promise<unknown> | undefined;
        model.afterRead = async () => {
          model.afterRead = null;
          // A staff-sensitive request exchanges fresh while the shared read is still enrolling.
          fresh = services.authenticate(billing, { fresh: true });
          await fresh;
        };
        const results = await Promise.allSettled([
          services.authenticate(first),
          services.authenticate(second),
          services.authenticate(third),
        ]);
        assert.deepEqual(
          results.map((result) => result.status),
          ['fulfilled', 'fulfilled', 'fulfilled'],
        );
        assert.ok(results.every((result) => result.status === 'fulfilled' && result.value !== null));
        assert.ok(await fresh);
        assert.equal(model.exchanges, 2, 'recovering requests take the fresh grant instead of exchanging again');
      } finally {
        Date.now = realNow;
      }
    }),
);

test(
  '#446: a Shopify-throttled installation read answers 409 BUSY with Retry-After, not 503',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ services, model, shop, handleAdminRequest }) => {
      model.providerThrottled = true;
      const response = await handleAdminRequest(
        new Request('https://synthetic.example/api/admin/products', {
          headers: { Authorization: `Bearer ${staffToken(shop)}` },
        }),
        services,
        { kind: 'list' },
      );
      assert.equal(response.status, 409);
      assert.equal(response.headers.get('Retry-After'), '2');
      assert.deepEqual(await response.json(), {
        code: 'BUSY',
        error: 'Shopify is busy right now. Wait a few seconds and try again.',
      });
      assert.equal(model.installationReads, 3, 'two bounded retries after the first throttled read');
      assert.equal(model.catalogReads, 0);
    }),
);

test(
  'production confirms a reinstall twice, advances once and rejects historical stale sessions',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, request }) => {
      const first = await services.authenticate(request());
      const original = model.install;
      model.install = 'gid://shopify/AppInstallation/32';
      // Fresh (staff-sensitive) requests and requests after the reuse window observe the provider.
      const next = await services.authenticate(request(), { fresh: true });
      assert.equal(required(next).tenantShopId, required(first).tenantShopId);
      assert.equal(required(next).installationGeneration, '2');
      assert.equal(model.installationReads, 3, 'new installation requires independent confirmation');
      // The reused observation now carries the new generation.
      assert.equal(required(await services.authenticate(request())).installationGeneration, '2');
      model.install = original;
      await assert.rejects(services.authenticate(request(), { fresh: true }), {
        message: 'Authentication unavailable',
      });
      assert.equal(required(await core.tenants.getManagedInstallationState(shop)).currentGeneration, '2');
      await assert.rejects(services.catalog.list(required(first), { query: '', cursor: null, limit: 10 }), {
        message: 'Admin installation changed',
      });
    }),
);

test(
  'production editor recovery refuses a replacement installation without reconciling it',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, request, handleAdminRequest }) => {
      assert.ok(await services.authenticate(request()));
      const before = await core.tenants.getManagedInstallationState(shop);
      model.rejectProductRead = () => {
        model.install = 'gid://shopify/AppInstallation/32';
      };
      const response = await handleAdminRequest(
        new Request('https://synthetic.example/api/admin/products/555/config', { headers: request().headers }),
        services,
        { kind: 'config', productId: 'gid://shopify/Product/555' },
      );
      assert.equal(response.status, 403);
      assert.equal(model.catalogReads, 1);
      assert.equal(model.installationReads, 2);
      assert.deepEqual(await core.tenants.getManagedInstallationState(shop), before);
    }),
);

test(
  'production provider drift during reinstall confirmation leaves the generation unchanged',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, request }) => {
      await services.authenticate(request());
      const before = await core.tenants.getManagedInstallationState(shop);
      model.install = 'gid://shopify/AppInstallation/33';
      model.afterRead = () => {
        model.install = 'gid://shopify/AppInstallation/34';
      };
      await assert.rejects(services.authenticate(request(), { fresh: true }), {
        message: 'Authentication unavailable',
      });
      assert.deepEqual(await core.tenants.getManagedInstallationState(shop), before);
    }),
);

test(
  'production concurrent verified sessions converge and concurrent reinstalls advance once',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ core, services, model, shop, request }) => {
      const actors = await Promise.all(Array.from({ length: 24 }, () => services.authenticate(request())));
      assert.equal(new Set(actors.map((actor) => required(actor).tenantShopId)).size, 1);
      assert.ok(actors.every((actor) => required(actor).installationGeneration === '1'));
      assert.equal(model.installationReads, 1, '#435: concurrent first requests share one installation read');
      model.install = 'gid://shopify/AppInstallation/35';
      const renewed = await Promise.all(
        Array.from({ length: 24 }, () => services.authenticate(request(), { fresh: true })),
      );
      assert.ok(renewed.every((actor) => required(actor).installationGeneration === '2'));
      assert.equal(required(await core.tenants.getManagedInstallationState(shop)).currentGeneration, '2');
    }),
);

for (const failure of ['exchange', 'provider', 'domain', 'durable-shop-id'])
  test(
    `production ${failure} failure cannot bootstrap an installation`,
    { skip: !database, timeout: 30000 },
    async () =>
      fixture(async ({ core, services, model, shop, numericId, request }) => {
        if (failure === 'exchange') model.exchangeFailed = true;
        if (failure === 'provider') model.providerFailed = true;
        if (failure === 'domain') model.domain = 'wrong.myshopify.com';
        if (failure === 'durable-shop-id')
          await core.transactions.run((tx) =>
            core.tenants.createShop(tx, {
              shopId: randomUUID(),
              shopDomain: shop,
              shopifyShopId: `${numericId}1`,
              externalInstallationId: model.install,
            }),
          );
        const before = await core.tenants.getManagedInstallationState(shop);
        await assert.rejects(services.authenticate(request()));
        assert.deepEqual(await core.tenants.getManagedInstallationState(shop), before);
        assert.equal(model.catalogReads, 0);
        if (failure === 'exchange') assert.equal(model.installationReads, 0);
      }),
  );

test(
  'technical readiness HTTP remains authenticated, private, staff-bound and read-only',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ services, model, shop, handleAdminRequest }) => {
      const url = 'https://synthetic.example/api/admin/readiness';
      const route = { kind: 'readiness' as const };
      const anonymous = await handleAdminRequest(new Request(url), services, route);
      assert.equal(anonymous.status, 401);
      assert.equal(model.exchanges, 0);
      const headers = { Authorization: `Bearer ${staffToken(shop)}` };
      const response = await handleAdminRequest(new Request(url, { headers }), services, route);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.match(required(response.headers.get('Vary')), /Authorization/);
      const body = await response.json();
      assert.equal(body.shop, shop);
      assert.equal(body.functions.transform, 'missing');
      assert.equal(body.trustedRelease, null);
      assert.equal(
        (await handleAdminRequest(new Request(`${url}?shop=wrong.myshopify.com`, { headers }), services, route)).status,
        403,
      );
      assert.equal(
        (await handleAdminRequest(new Request(url, { headers, method: 'POST' }), services, route)).status,
        405,
      );
      model.userScopes = '';
      // #435: a removed staff permission applies from the next fresh exchange (staff-sensitive
      // action) or once the reused online grant expires.
      await services.authenticate(new Request(url, { headers }), { fresh: true });
      assert.equal((await handleAdminRequest(new Request(url, { headers }), services, route)).status, 403);
      assert.equal(model.catalogReads, 0);
      assert.doesNotMatch(JSON.stringify(body), /staffId|sessionId|accessToken|privateEnvelope/);
    }),
);

test('readiness collection fingerprints match the reviewed Function query artifacts', async () => {
  const source = await readFile(new URL('../../src/server/admin/store-function-setup.ts', import.meta.url), 'utf8');
  for (const path of [
    'extensions/insignia-cart-transform/src/cart_transform_run.graphql',
    'extensions/insignia-cart-validation/src/cart_validations_generate_run.graphql',
  ]) {
    const bytes = await readFile(new URL(`../../../../${path}`, import.meta.url));
    assert.ok(source.includes(createHash('sha256').update(bytes).digest('hex')));
  }
});

test(
  'B2: a catalog list whose online token is revoked by a concurrent fresh exchange still answers 200',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ services, model, shop, handleAdminRequest }) => {
      model.revokeOnExchange = true;
      const headers = { Authorization: `Bearer ${staffToken(shop)}` };
      assert.ok(await services.authenticate(new Request('https://synthetic.example/api/admin/products', { headers })));
      model.beforeGraphql = async (query) => {
        if (!query.includes('M5001Products')) return;
        model.beforeGraphql = null;
        // A staff-sensitive request (publish, order artwork) exchanges while the list is reading.
        assert.ok(
          await services.authenticate(new Request('https://synthetic.example/api/admin/billing', { headers }), {
            fresh: true,
          }),
        );
      };
      const response = await handleAdminRequest(
        new Request('https://synthetic.example/api/admin/products', { headers }),
        services,
        { kind: 'list' },
      );
      assert.equal(response.status, 200);
      assert.equal((await response.json()).products[0].title, 'Synthetic bootstrap shirt');
      // The list adopted the fresh request's grant instead of exchanging again.
      assert.equal(model.exchanges, 2);
    }),
);

test(
  'B2 measure: online exchanges and Shopify calls per Home and Products page load',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ services, model, shop, handleAdminRequest }) => {
      model.revokeOnExchange = true;
      // Session tokens are minted on the real clock: JWT verification reads it through new Date().
      const token = staffToken(shop);
      const call = (path: string, route: Parameters<typeof handleAdminRequest>[2]) =>
        handleAdminRequest(
          new Request(`https://synthetic.example${path}`, { headers: { Authorization: `Bearer ${token}` } }),
          services,
          route,
        );
      // Home: setup status, products panel and billing in parallel; Products: list and billing.
      const home = () =>
        Promise.all([
          call('/api/admin/setup-status', { kind: 'setup-status' }),
          call('/api/admin/products', { kind: 'list' }),
          call('/api/admin/billing', { kind: 'billing' }),
        ]);
      const products = () =>
        Promise.all([call('/api/admin/products', { kind: 'list' }), call('/api/admin/billing', { kind: 'billing' })]);
      const measured: Record<string, { exchanges: number; shopify: number; statuses: number[] }> = {};
      const measure = async (name: string, load: () => Promise<Response[]>) => {
        const before = { exchanges: model.exchanges, shopify: model.graphqlCalls.length };
        const responses = await load();
        measured[name] = {
          exchanges: model.exchanges - before.exchanges,
          shopify: model.graphqlCalls.length - before.shopify,
          // Billing has no partner configuration in this fixture: its 503 is that, not authentication.
          statuses: responses.map((response) => response.status),
        };
      };
      const realNow = Date.now;
      try {
        await measure('home (first load)', home);
        Date.now = () => realNow() + 31_000; // the installation observation expired
        await measure('products (31 s later)', products);
        Date.now = () => realNow() + 62_000;
        await measure('home (62 s later)', home);
      } finally {
        Date.now = realNow;
      }
      console.log(`B2 page-load measurement ${JSON.stringify(measured)}`);
      assert.deepEqual(measured['home (first load)']?.statuses, [200, 200, 503]);
      assert.deepEqual(measured['products (31 s later)']?.statuses, [200, 503]);
      assert.deepEqual(measured['home (62 s later)']?.statuses, [200, 200, 503]);
      // One exchange for the staff session; later page loads reuse its grant.
      assert.equal(measured['home (first load)']?.exchanges, 1);
      assert.equal(measured['products (31 s later)']?.exchanges, 0);
      assert.equal(measured['home (62 s later)']?.exchanges, 0);
    }),
);

test(
  'B2: a request keeps working after another request of the same staff session exchanged again',
  { skip: !database, timeout: 30000 },
  async () =>
    fixture(async ({ services, model, shop }) => {
      model.revokeOnExchange = true;
      const headers = { Authorization: `Bearer ${staffToken(shop)}` };
      const first = required(
        await services.authenticate(new Request('https://synthetic.example/api/admin/products', { headers }), {
          fresh: true,
        }),
      );
      // A publish or order artwork request exchanges fresh, which revokes the first token at Shopify.
      assert.ok(
        await services.authenticate(new Request('https://synthetic.example/api/admin/products', { headers }), {
          fresh: true,
        }),
      );
      const reads = model.catalogReads;
      // The first request's later Shopify calls use the newer token of its own session.
      const page = await services.catalog.list(first, { query: '', cursor: null, limit: 10 });
      assert.equal(required(page.products[0]).title, 'Synthetic bootstrap shirt');
      assert.equal(model.catalogReads, reads + 1);
      assert.equal(model.exchanges, 2);
    }),
);
