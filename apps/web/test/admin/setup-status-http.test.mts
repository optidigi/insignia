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
function request(method = 'GET', suffix = '', authorized = true) {
  return new Request(`https://app.example/api/admin/setup-status${suffix}`, {
    method,
    headers: authorized ? { Authorization: 'Bearer synthetic' } : {},
  });
}
const route = { kind: 'setup-status' } as const;

test('setup status is a private read-only projection scoped to the authenticated actor', async () => {
  let reads = 0;
  const services = adminServices({
    authenticate: async () => actor,
    setupStatus: async (current) => {
      assert.equal(current, actor);
      reads++;
      return { hasPublishedProduct: true };
    },
  });
  const result = await handleAdminRequest(request(), services, route);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { hasPublishedProduct: true });
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await handleAdminRequest(request('PUT'), services, route)).status, 405);
  assert.equal((await handleAdminRequest(request('GET', '?shop=other.myshopify.com'), services, route)).status, 403);
  assert.equal((await handleAdminRequest(request('GET', '', false), services, route)).status, 401);
  assert.equal(
    (
      await handleAdminRequest(
        request(),
        adminServices({ ...services, authenticate: async () => ({ ...actor, canRead: false }) }),
        route,
      )
    ).status,
    403,
  );
  assert.equal(reads, 1);
});

test('only a staff member who can edit starts a new store’s wait, from the app itself', async () => {
  const prepared: unknown[] = [];
  const services = (canEdit: boolean) =>
    adminServices({
      appOrigin: 'https://app.example',
      authenticate: async () => ({ ...actor, canEdit }),
      setupStatus: async (_actor, prepare) => {
        prepared.push(prepare);
        return { hasPublishedProduct: false, storePreparingUntil: '2026-12-22T12:46:00.000Z' };
      },
    });
  const post = (body: unknown, origin = 'https://app.example') =>
    new Request('https://app.example/api/admin/setup-status', {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic', 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(body),
    });
  const command = { action: 'prepare' };
  assert.equal((await handleAdminRequest(post(command), services(false), route)).status, 403);
  assert.equal((await handleAdminRequest(post(command, 'https://other.example'), services(true), route)).status, 403);
  assert.equal((await handleAdminRequest(post({ action: 'other' }), services(true), route)).status, 422);
  assert.deepEqual(prepared, []);
  const result = await handleAdminRequest(post(command), services(true), route);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    hasPublishedProduct: false,
    storePreparingUntil: '2026-12-22T12:46:00.000Z',
  });
  assert.deepEqual(prepared, [true]);
});

test('setup status is unavailable, not invented, when the service is absent', async () => {
  const services = adminServices({ authenticate: async () => actor });
  assert.equal((await handleAdminRequest(request(), services, route)).status, 503);
});
