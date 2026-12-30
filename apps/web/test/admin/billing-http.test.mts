import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import { adminServices } from './support/fixtures.mts';

const actor = {
  shop: 'example.myshopify.com',
  shopId: 'gid://shopify/Shop/1',
  installationId: 'install',
  tenantShopId: 'tenant',
  installationGeneration: '1',
  staffId: 'staff',
  sessionId: 'session',
  expiresAtMs: Date.now() + 60000,
  canRead: true,
  canEdit: false,
};
const view: import('../../src/shared/billing-view.js').BillingView = {
  status: 'inactive',
  observedAt: '2026-10-17T10:00:00.000Z',
  trialEndsAt: null,
  currentCycle: null,
  scheduledCancellation: false,
  pendingChange: false,
  newActionsAllowed: false,
  standardPrice: { amount: '49.99', currency: 'USD', intervalDays: 30 },
  recurringPrice: null,
  developmentTerms: false,
  managementUrl: null,
};
function request(method = 'GET', suffix = '', authorized = true) {
  return new Request(`https://app.example/api/admin/billing${suffix}`, {
    method,
    headers: authorized ? { Authorization: 'Bearer synthetic' } : {},
  });
}
test('billing is a private read-only authenticated projection scoped to the current actor', async () => {
  let reads = 0;
  const services = adminServices({
    authenticate: async () => actor,
    billing: async (current) => {
      assert.equal(current, actor);
      reads++;
      return view;
    },
  });
  const result = await handleAdminRequest(request(), services, { kind: 'billing' });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), view);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await handleAdminRequest(request('POST'), services, { kind: 'billing' })).status, 405);
  assert.equal(
    (await handleAdminRequest(request('GET', '?shop=other.myshopify.com'), services, { kind: 'billing' })).status,
    403,
  );
  assert.equal((await handleAdminRequest(request('GET', '', false), services, { kind: 'billing' })).status, 401);
  assert.equal(
    (
      await handleAdminRequest(
        request(),
        adminServices({ ...services, authenticate: async () => ({ ...actor, canRead: false }) }),
        { kind: 'billing' },
      )
    ).status,
    403,
  );
  assert.equal(reads, 1);
});
test('staff without product rights learn only whether the plan has production tools, and only for their orders', async () => {
  const ask = async (rights: object, suffix: string) => {
    const response = await handleAdminRequest(
      request('GET', suffix),
      adminServices({
        authenticate: async () => ({ ...actor, canRead: false, ...rights }),
        billing: async () => ({ ...view, productionTools: true, setupCopy: true, logoLater: true }),
      }),
      { kind: 'billing' },
    );
    return [response.status, await response.json()];
  };
  const refused = [403, { error: 'Read permission required', code: 'READ_PERMISSION_REQUIRED' }];
  assert.deepEqual(await ask({ canReadOrders: true }, '?for=orders'), [
    200,
    { productionTools: true, code: 'READ_PERMISSION_REQUIRED' },
  ]);
  assert.deepEqual(await ask({ canReadOrders: true }, ''), refused);
  assert.deepEqual(await ask({ canReadOrders: false }, '?for=orders'), refused);
});
test('provider failure is unavailable rather than an invented inactive subscription', async () => {
  const response = await handleAdminRequest(
    request(),
    adminServices({
      authenticate: async () => actor,
      billing: async () => {
        throw new Error('private provider detail');
      },
    }),
    { kind: 'billing' },
  );
  assert.equal(response.status, 503);
  assert.equal(JSON.stringify(await response.json()).includes('private provider detail'), false);
});

test('#1332: choosing products needs a fresh owner session, a valid list and the choice that was seen', async () => {
  const route = { kind: 'included-products' } as const;
  let owner = true;
  const fresh: unknown[] = [];
  const asked: unknown[] = [];
  let result: 'chosen' | 'changed' | 'denied' = 'chosen';
  const services = adminServices({
    authenticate: async (_request, options) => {
      fresh.push(options?.fresh === true);
      return { ...actor, canEdit: true, isAccountOwner: owner };
    },
    includedProducts: {
      list: async (_actor, input) => {
        asked.push(input);
        return { products: [], nextCursor: null };
      },
      choose: async (_actor, input) => {
        asked.push(input);
        return result;
      },
    },
  });
  const url = 'https://app.example/api/admin/included-products';
  const list = (query: string) =>
    handleAdminRequest(
      new Request(`${url}?${query}`, { headers: { Authorization: 'Bearer synthetic' } }),
      services,
      route,
    );
  const choose = (body: unknown, origin = 'https://app.example') =>
    handleAdminRequest(
      new Request(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer synthetic', Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      services,
      route,
    );
  const choice = { places: 3, productIds: ['7', '8'], version: 'none' };
  for (const query of [
    '',
    'places=0',
    'places=1001',
    'places=3&cursor=x',
    'places=3&ids=1,',
    `places=3&q=${'x'.repeat(101)}`,
  ])
    assert.equal((await list(query)).status, 422, query);
  for (const body of [
    { ...choice, places: 1 },
    { ...choice, productIds: [] },
    { ...choice, productIds: ['7', '7'] },
    { ...choice, productIds: ['gid'] },
    { ...choice, version: 1 },
    { ...choice, shop: 'x' },
  ])
    assert.equal((await choose(body)).status, 422, JSON.stringify(body));
  assert.equal((await choose(choice, 'https://other.example')).status, 403);
  assert.deepEqual(asked, []);

  assert.equal((await list('places=3&q=%20cap%20&cursor=5&publishing=9')).status, 200);
  assert.deepEqual(asked.pop(), { places: 3, publishing: '9', ids: null, query: 'cap', cursor: '5' });
  fresh.length = 0;
  assert.equal((await choose(choice)).status, 200);
  assert.deepEqual(fresh, [false, true]);
  assert.deepEqual(asked.pop(), choice);
  result = 'changed';
  assert.equal((await choose(choice)).status, 409);
  result = 'denied';
  assert.equal((await choose(choice)).status, 403);

  owner = false;
  asked.length = 0;
  for (const refused of [await list('places=3'), await choose(choice)]) {
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, 'STORE_OWNER_REQUIRED');
  }
  assert.deepEqual(asked, []);
});

test('B2: viewing billing reuses the session grant; signing still exchanges fresh', async () => {
  const options: unknown[] = [];
  const services = adminServices({
    authenticate: async (_request, received) => {
      options.push(received);
      return actor;
    },
    billing: async () => view,
  });
  assert.equal((await handleAdminRequest(request(), services, { kind: 'billing' })).status, 200);
  await handleAdminRequest(
    new Request('https://app.example/api/admin/signing', { headers: { Authorization: 'Bearer synthetic' } }),
    services,
    { kind: 'signing' },
  );
  assert.deepEqual(options, [undefined, { fresh: true }]);
});
