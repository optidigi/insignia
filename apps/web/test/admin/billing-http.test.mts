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

test('the Free product choice requires a fresh owner session and an explicit previous choice', async () => {
  const productId = 'gid://shopify/Product/7';
  const route = { kind: 'config', productId } as const;
  let owner = false;
  let calls = 0;
  const services = adminServices({
    authenticate: async () => ({ ...actor, canEdit: true, canReadOrders: true, isAccountOwner: owner }),
    catalog: {
      get: async () => ({ id: productId, title: 'Fixture', status: 'ACTIVE', imageUrl: null, variants: [] }),
    },
    configs: {
      chooseFreeProduct: async (_actor, product, expected) => {
        calls++;
        assert.equal(product, productId);
        assert.equal(expected, '2');
        return 'conflict';
      },
    },
  });
  const choose = (body: Record<string, unknown>) =>
    new Request('https://app.example/api/admin/products/7/config', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer synthetic',
        Origin: 'https://app.example',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'free-choice-1',
      },
      body: JSON.stringify({ action: 'choose-free-product', ...body }),
    });
  assert.equal((await handleAdminRequest(choose({}), services, route)).status, 422);
  const staff = await handleAdminRequest(choose({ expectedProductId: '2' }), services, route);
  assert.equal(staff.status, 403);
  // Staff without owner access get a stable reason the page can name.
  assert.equal((await staff.json()).code, 'STORE_OWNER_REQUIRED');
  owner = true;
  assert.equal((await handleAdminRequest(choose({ expectedProductId: '2' }), services, route)).status, 409);
  assert.equal(calls, 1);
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
