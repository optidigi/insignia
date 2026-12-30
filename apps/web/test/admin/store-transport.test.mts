import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicationAdminAdapter, isStaffRefusal } from '@insignia/shopify';
import { STORE_INSTALLATION_ID, storeBody } from '../../../../packages/shopify/test/store-body.ts';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import { createPublicationAuthority, createStoreObserver } from '../../src/server/admin/publication-authority.ts';
import { createStoreFunctionSetup } from '../../src/server/admin/store-function-setup.ts';
import { type ShopCredentials, storeTransport } from '../../src/server/admin/store-transport.ts';
import { adminActor } from './support/fixtures.mts';
import { store } from './support/function-store.mts';

const { appId, appClientId } = PRODUCTION.app;
const SHOP_TOKEN = 'shop-token';
const STAFF_TOKEN = 'staff-token';
/** Shopify answers 401 to it. */
const DEAD_TOKEN = 'dead-token';
const denied = { errors: [{ message: 'private', extensions: { code: 'ACCESS_DENIED' } }] };

const usable = (accessToken: string, shopDomain: string) => ({
  kind: 'usable' as const,
  shopDomain,
  accessToken,
  accessExpiresAt: new Date(Date.now() + 3_600_000),
});

const shopToken = (acquire: ShopCredentials['acquire']): ShopCredentials => ({
  acquire,
  rejected: async () => assert.fail('nothing was rejected'),
});

/** Shopify as a staff member with limited rights sees it: `refuses` names the operations it denies to their token. */
function employee(
  t: import('node:test').TestContext,
  refuses: RegExp,
  functions = store({ transform: true, validation: true }),
  { shop: replaced, owner = false }: { shop?: (shopDomain: string) => ShopCredentials; owner?: boolean } = {},
) {
  const actor: AdminActor = adminActor({
    isAccountOwner: owner,
    shopId: 'gid://shopify/Shop/101',
    installationId: STORE_INSTALLATION_ID,
    expiresAtMs: Date.now() + 3_600_000,
  });
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const token = new Headers(init.headers).get('x-shopify-access-token');
    const { query } = JSON.parse(String(init.body)) as { query: string };
    const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? '';
    sent.push(`${operation}:${token}`);
    if (token === DEAD_TOKEN) return new Response(null, { status: 401 });
    if (token === STAFF_TOKEN && refuses.test(operation)) return Response.json({ data: null, ...denied });
    if (operation === 'InsigniaReadPublicConfig')
      return Response.json({ data: { shop: { id: actor.shopId, field: null } } });
    if (operation === 'InsigniaOwnedFunctions') {
      const answer = await functions.transport.execute({ operation: 'function_ownership' } as never, () => true);
      const release = storeBody({
        shopifyShopId: actor.shopId,
        appId,
        appKey: appClientId,
        apiVersion: PRODUCTION.functions.apiVersion,
      });
      const body = JSON.parse(JSON.stringify(answer.body).replaceAll('synthetic-client', appClientId));
      body.data.currentAppInstallation = release.data.currentAppInstallation;
      return Response.json(body);
    }
    throw new Error(`unexpected ${operation}`);
  });
  const state = { active: true };
  const sessions = {
    active: async () => {
      if (!state.active) throw new Error('Admin installation changed');
    },
    grant: () => ({ shop: actor.shop, accessToken: STAFF_TOKEN, expiresAtMs: Date.now() + 3_600_000 }),
    call: (_actor: unknown, run: () => Promise<unknown>) => run(),
    authenticateFresh: async () => actor,
    correlationId: () => undefined,
  } as unknown as Parameters<typeof createStoreFunctionSetup>[0]['sessions'];
  const shop = replaced?.(actor.shop) ?? shopToken(async () => usable(SHOP_TOKEN, actor.shop));
  const observe = createStoreObserver({ appId, appClientId, functions: PRODUCTION.functions, sessions, shop });
  const logged: string[] = [];
  const log = (level: string) => (event: string, details: object) => {
    logged.push(`${level} ${event} ${Object.values(details).filter(Boolean).join(' ')}`);
  };
  const authority = createPublicationAuthority({ sessions, observe });
  const setup = createStoreFunctionSetup({
    app: { id: appId, clientId: appClientId },
    sessions,
    shop,
    functions: PRODUCTION.functions,
    authority,
    logger: { info: log('info'), warn: log('warn'), error: log('error') } as never,
  });
  return { actor, sent, state, observe, authority, setup, logged, functions };
}

test('a store that is set up passes the check for an employee whom Shopify refuses the Function read', async (t) => {
  const e = employee(t, /InsigniaOwnedFunctions/);
  assert.equal(await e.authority.verify(e.actor), true);
  assert.deepEqual(await e.setup.check(e.actor, 'publish'), { status: 'ready' });
  assert.deepEqual(e.sent, [`InsigniaOwnedFunctions:${SHOP_TOKEN}`], 'one read, as before');
});

test("the shop's token reads nothing for staff who can't edit, or once the installation or grant ended", async (t) => {
  const e = employee(t, /InsigniaOwnedFunctions/);
  await assert.rejects(e.observe({ ...e.actor, canEdit: false }));
  e.state.active = false;
  await assert.rejects(e.observe(e.actor), { kind: 'credential_inactive' });
  await assert.rejects(e.observe({ ...e.actor, canEdit: false }));
  assert.deepEqual(e.sent, []);
});

test("only the Function read uses the shop's token, and only for the staff member's own store", async (t) => {
  const e = employee(t, /^$/);
  const tenant = { shopId: 'tenant-1', installationGeneration: '1', shopifyShopId: e.actor.shopId, appId };
  const read = (shop: ShopCredentials) => {
    const transport = storeTransport({
      owner: false,
      staff: { acquire: async () => usable(STAFF_TOKEN, e.actor.shop) },
      shop,
    });
    return createPublicationAdminAdapter({ transport }).read({ ...tenant, field: 'public_config' });
  };
  await read(shopToken(async () => usable(SHOP_TOKEN, e.actor.shop)));
  assert.deepEqual(e.sent, [`InsigniaReadPublicConfig:${STAFF_TOKEN}`]);

  const other = employee(t, /^$/, undefined, {
    shop: () => shopToken(async () => usable(SHOP_TOKEN, 'other.myshopify.com')),
  });
  await other.observe(other.actor);
  assert.deepEqual(other.sent, [`InsigniaOwnedFunctions:${STAFF_TOKEN}`]);
});

test("while the shop's token can't be used, the staff member's own token reads the Functions, as before", async (t) => {
  for (const kind of ['missing', 'reauth_required', 'inactive'] as const) {
    const e = employee(t, /^$/, undefined, { shop: () => shopToken(async () => ({ kind })) });
    assert.equal(await e.authority.verify(e.actor), true, kind);
    assert.deepEqual(e.sent, [`InsigniaOwnedFunctions:${STAFF_TOKEN}`], kind);
  }
  const busy = employee(t, /^$/, undefined, {
    shop: () => shopToken(async () => ({ kind: 'temporarily_unavailable', cause: 'busy' })),
  });
  assert.equal(await busy.authority.verify(busy.actor), true);
  const broken = employee(t, /^$/, undefined, {
    shop: () => shopToken(async () => Promise.reject(new Error('database unavailable'))),
  });
  assert.equal(await broken.authority.verify(broken.actor), true);
});

test("a 401 on the shop's token is reported for that token, and is no refusal of the staff member's grant", async (t) => {
  const reported: unknown[] = [];
  const e = employee(t, /^$/, undefined, {
    shop: (shopDomain) => ({
      acquire: async () => ({ ...usable(DEAD_TOKEN, shopDomain), credentialVersion: '7' }),
      rejected: async (input) => {
        reported.push(input);
        return 'refreshed';
      },
    }),
  });
  await e.observe(e.actor);
  assert.deepEqual(e.sent, [`InsigniaOwnedFunctions:${DEAD_TOKEN}`, `InsigniaOwnedFunctions:${STAFF_TOKEN}`]);
  assert.deepEqual(reported, [
    {
      shopId: e.actor.tenantShopId,
      installationGeneration: e.actor.installationGeneration,
      credentialVersion: '7',
    },
  ]);
});

test('the account owner is never sent to the store owner: their refusal stays a stopped setup', async (t) => {
  const e = employee(t, /CreateOwned/, store(), { owner: true });
  assert.deepEqual(await e.setup.check(e.actor, 'publish'), { status: 'interrupted' });
  assert.deepEqual(e.logged, ['warn store_functions_blocking STOPPED']);
});

test('a refusal of a write is named, not ours, and leaves the store as it was', async (t) => {
  const e = employee(t, /CreateOwned/, store());
  assert.deepEqual(await e.setup.check(e.actor, 'draft'), { status: 'staff-refused' });
  assert.equal(e.setup.preparingUntil(e.actor), null, 'nothing was started, so nothing is being prepared');
  assert.deepEqual(await e.setup.check(e.actor, 'publish'), { status: 'staff-refused' });
  assert.deepEqual([e.functions.state.transform, e.functions.state.validation], [null, null]);
  assert.deepEqual(
    e.sent.filter((entry) => entry.includes('CreateOwned')),
    [`InsigniaCreateOwnedTransform:${STAFF_TOKEN}`, `InsigniaCreateOwnedTransform:${STAFF_TOKEN}`],
  );
  assert.deepEqual(new Set(e.logged), new Set(['info store_functions_blocking STAFF_REFUSED']));
});

test('a refused field write reaches the publish as a refusal', async (t) => {
  const e = employee(t, /InsigniaReadPublicConfig/);
  const transport = storeTransport({
    staff: { acquire: async () => usable(STAFF_TOKEN, e.actor.shop) },
    owner: false,
    shop: null,
  });
  const read = createPublicationAdminAdapter({ transport }).read({
    shopId: 'tenant-1',
    installationGeneration: '1',
    shopifyShopId: e.actor.shopId,
    appId,
    field: 'public_config',
  });
  await assert.rejects(read, (error) => isStaffRefusal(error));
});
