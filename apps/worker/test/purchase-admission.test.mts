import assert from 'node:assert/strict';
import test from 'node:test';
import { STORE_INSTALLATION_ID, STORE_MISMATCHES, storeBody } from '../../../packages/shopify/test/store-body.ts';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import { createProductionPurchaseAdmission } from '../dist/purchase-admission.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { orderFixture } from './support/order-fixture.mts';

const now = new Date('2026-10-13T12:00:00.000Z');
const shopDomain = 'synthetic.myshopify.com';
const qualification = {
  origin: {
    creatorAppId: 'gid://shopify/App/77',
    supportedFrom: '2026-10-13T11:00:00Z',
  },
  appId: '123',
  appClientId: 'synthetic-client',
};
const order = orderFixture({
  shopId: 'synthetic',
  installationGeneration: '1',
  createdAt: '2026-10-13T11:30:00Z',
  observedAt: now.toISOString(),
  checkoutOrigin: { creatorAppId: 'gid://shopify/App/77', sourceName: 'web', checkoutTokenDigest: 'a'.repeat(64) },
});
/** The worker's own admission against what Shopify answers for the store. */
async function admit(t: test.TestContext, change: (typeof STORE_MISMATCHES)[number][1] = () => {}) {
  const { data } = storeBody({
    shopifyShopId: 'gid://shopify/Shop/101',
    appId: qualification.appId,
    appKey: qualification.appClientId,
    apiVersion: PRODUCTION.functions.apiVersion,
  });
  change(data);
  const requests = t.mock.method(globalThis, 'fetch', async () => Response.json({ data }));
  const port = createProductionPurchaseAdmission({
    core: durableCoreFixture({
      tenants: {
        getActiveProviderScope: async () => ({
          shopId: 'synthetic',
          installationGeneration: '1',
          shopDomain,
          shopifyShopId: '101',
          externalInstallationId: STORE_INSTALLATION_ID,
        }),
      },
    }),
    credentials: {
      acquire: async () => ({
        kind: 'usable',
        shopDomain,
        accessToken: 'synthetic',
        accessExpiresAt: new Date(+now + 60_000),
      }),
    },
    qualification,
    releaseProfile: PRODUCTION,
    clock: () => now,
  });
  assert(port);
  try {
    return await port.admit({ order });
  } finally {
    assert.equal(requests.mock.callCount(), 1);
    requests.mock.restore();
  }
}
test('an order of a store that shows the running release is admitted on one request', async (t) => {
  assert.deepEqual(await admit(t), {
    creatorAppId: qualification.origin.creatorAppId,
    enforcementObservedAt: now.toISOString(),
  });
});
for (const [name, change, reason] of STORE_MISMATCHES)
  test(`an order is not admitted while the store shows ${name}`, async (t) => {
    await assert.rejects(admit(t, change), (error: Error) => {
      assert.equal(error.name, 'CheckoutUnverifiedError');
      assert.equal((error.cause as { reason?: string }).reason, reason);
      return true;
    });
  });
test('missing native qualification leaves admission absent without touching any capability', () => {
  const core = new Proxy(durableCoreFixture({}), {
    get() {
      throw new Error('Unqualified capability access');
    },
  });
  const credentials = {
    async acquire() {
      throw new Error('Unqualified credential access');
    },
  };
  for (const absent of [{ qualification: null }, {}])
    assert.equal(
      createProductionPurchaseAdmission({ core, credentials, ...absent, releaseProfile: PRODUCTION }),
      undefined,
    );
});
