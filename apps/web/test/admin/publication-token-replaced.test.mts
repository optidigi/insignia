import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { before, type TestContext, test } from 'node:test';
import { build } from 'esbuild';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import type { createMerchantCatalog } from '../../src/server/admin/merchant-catalog.ts';
import type { createPublicationActivation } from '../../src/server/admin/publication-activation.ts';
import type { createStaffSessions } from '../../src/server/admin/staff-session.ts';

/** The real staff sessions, publication ports and catalog; only the database and Shopify are doubles. */
let modules: {
  createStaffSessions: typeof createStaffSessions;
  createPublicationActivation: typeof createPublicationActivation;
  createMerchantCatalog: typeof createMerchantCatalog;
};
before(async () => {
  const output = new URL('../../.astro/publication-token-replaced.mjs', import.meta.url);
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

const shop = 'token-replaced.myshopify.com';
const shopId = 'gid://shopify/Shop/77';
const productId = 'gid://shopify/Product/555';
type Remote = Parameters<
  Parameters<typeof createPublicationActivation>[0]['core']['productionActivations']['create']
>[0]['remote'];

async function publishing(t: TestContext) {
  /** Shopify accepts only the newest online token of a staff session. */
  let accepted = '';
  let exchanges = 0;
  let userScopes = ['read_products', 'write_products'];
  /** Holds an exchange's answer back after Shopify has already replaced the token. */
  let answer: Promise<void> | null = null;
  const sent: { operation: string; token: string; status: number }[] = [];
  const state = {
    active: true,
    shopId: 'tenant',
    shopifyShopId: '77',
    currentGeneration: '1',
    externalInstallationId: 'gid://shopify/AppInstallation/1',
  };
  let remote: Remote | undefined;
  const core = {
    tenants: {
      getManagedInstallationState: async () => state,
      getActiveAuthorizationScope: async () => ({ shopDomain: shop, shopifyShopId: '77' }),
      ensureManagedInstallation: async () => ({ outcome: 'REUSED', state }),
    },
    transactions: { run: (work: (tx: unknown) => unknown) => Promise.resolve(work({})) },
    productionActivations: {
      create: (options: { remote: Remote }) => {
        remote = options.remote;
        return { publications: {} };
      },
    },
  };
  const sessions = modules.createStaffSessions({
    core: core as never,
    shopify: {
      verify: async () => ({ shop, staffId: '23', sessionId: 'synthetic-session', expiresAtMs: Date.now() + 60_000 }),
      exchangeOnline: async () => {
        const accessToken = `token-${++exchanges}`;
        accepted = accessToken;
        await answer;
        return {
          shop,
          staffId: '23',
          accessToken,
          expiresAtMs: Date.now() + 3_600_000,
          appScopes: ['read_products', 'write_products'],
          userScopes,
        };
      },
      readInstallation: async () => ({
        shop,
        shopId,
        installationId: state.externalInstallationId,
        grantedScopes: ['read_products', 'write_products'],
        ianaTimezone: 'Europe/Amsterdam',
      }),
    } as never,
    enrollUninstall: (async () => {}) as never,
    offlineBootstrap: false,
    logger: { info() {}, warn() {}, error() {} } as never,
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body)) as { query: string };
    const token = new Headers(init.headers).get('x-shopify-access-token') ?? '';
    const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? 'unknown';
    const status = token === accepted ? 200 : 401;
    sent.push({ operation, token, status });
    if (status === 401) return new Response(null, { status });
    if (operation === 'InsigniaReadPublicConfig') return Response.json({ data: { shop: { id: shopId, field: null } } });
    if (operation === 'InsigniaReadPolicy')
      return Response.json({ data: { node: { __typename: 'Product', id: productId, field: null } } });
    assert.match(query, /currencyCode/);
    return Response.json({ data: { shop: { currencyCode: 'EUR' } } });
  });
  const publish = async () => {
    const actor = await sessions.authenticate(
      new Request('https://synthetic.example/api/admin', { headers: { Authorization: 'Bearer synthetic' } }),
      { fresh: true },
    );
    assert.ok(actor);
    return actor;
  };
  const actor = await publish();
  modules.createPublicationActivation({
    core: core as never,
    app: { appId: '99', appClientId: 'a'.repeat(32) },
    releaseProfile: { name: 'production' } as never,
    sessions,
    authority: { mayWrite: () => true } as never,
    readiness: {} as never,
  })(actor);
  assert.ok(remote);
  return {
    actor,
    remote,
    sent,
    catalog: modules.createMerchantCatalog(sessions, {} as never),
    exchanges: () => exchanges,
    revokeAll: () => {
      accepted = '';
    },
    narrowPermissions: () => {
      userScopes = ['read_products'];
    },
    /** Another publish of the same staff session: Shopify has replaced the token, its answer is still under way. */
    otherPublish() {
      const held = Promise.withResolvers<void>();
      answer = held.promise;
      const settled: Promise<AdminActor> = publish();
      return { answered: held.resolve, settled };
    },
  };
}
const tenant = { shopId: 'tenant', installationGeneration: '1', shopifyShopId: shopId, appId: '99' };
const target = { ...tenant, field: 'public_config' as const };
const turn = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a publish read refused while another publish replaces the token waits for it and is repeated once', async (t) => {
  const f = await publishing(t);
  const other = f.otherPublish();
  await turn();
  const reads = Promise.all([f.remote.read(target), f.remote.read({ ...tenant, field: 'policy', productId })]);
  await turn();
  assert.deepEqual(
    f.sent.map(({ token, status }) => [token, status]),
    [
      ['token-1', 401],
      ['token-1', 401],
    ],
  );
  other.answered();
  assert.deepEqual(await reads, [null, null]);
  assert.deepEqual(
    f.sent.slice(2).map(({ token, status }) => [token, status]),
    [
      ['token-2', 200],
      ['token-2', 200],
    ],
  );
  await other.settled;
  assert.equal(f.exchanges(), 2, 'the repeated reads exchange nothing, so they revoke no other request');
});

test('the shop currency a publish reads before its command is repeated the same way', async (t) => {
  const f = await publishing(t);
  const other = f.otherPublish();
  await turn();
  const currency = f.catalog.shopCurrency(f.actor);
  await turn();
  other.answered();
  assert.equal(await currency, 'EUR');
  assert.deepEqual(
    f.sent.map(({ token }) => token),
    ['token-1', 'token-2'],
  );
  await other.settled;
});

test('a refused publish write is sent once, even when a newer token follows', async (t) => {
  const f = await publishing(t);
  const other = f.otherPublish();
  await turn();
  const value = `${'0'.repeat(32)}:1:pending`;
  const write = f.remote.set({ ...tenant, field: 'registration', productId, value, compareDigest: null });
  const refused = assert.rejects(write, { kind: 'unauthorized' });
  await turn();
  other.answered();
  await refused;
  await other.settled;
  assert.deepEqual(f.sent, [{ operation: 'InsigniaSetMetafield', token: 'token-1', status: 401 }]);
});

test('a refused publish read is not repeated without a newer token of the same permissions', async (t) => {
  await t.test('no other exchange: the app was removed, or the staff member logged out', async (t) => {
    const f = await publishing(t);
    const other = f.otherPublish();
    other.answered();
    await other.settled;
    await f.remote.read(target); // Adopts token-2, the newest.
    f.sent.length = 0;
    f.revokeAll();
    await assert.rejects(f.remote.read(target), { kind: 'unauthorized' });
    assert.equal(f.sent.length, 1);
    assert.equal(f.exchanges(), 2);
  });
  await t.test('the newer token has other permissions', async (t) => {
    const f = await publishing(t);
    f.narrowPermissions();
    const other = f.otherPublish();
    await turn();
    const read = assert.rejects(f.remote.read(target), { kind: 'unauthorized' });
    await turn();
    other.answered();
    await read;
    await other.settled;
    assert.deepEqual(
      f.sent.map(({ token }) => token),
      ['token-1'],
    );
  });
});
