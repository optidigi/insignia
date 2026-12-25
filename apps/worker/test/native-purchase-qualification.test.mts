import assert from 'node:assert/strict';
import test from 'node:test';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import * as admission from '../dist/purchase-admission.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { orderFixture } from './support/order-fixture.mts';

const input = { appId: '123', appClientId: 'synthetic-client', releaseProfile: PRODUCTION };
const resolve = (changes: Partial<Parameters<typeof admission.resolveNativePurchaseQualification>[0]> = {}) =>
  admission.resolveNativePurchaseQualification({ ...input, ...changes });

const now = new Date('2026-10-14T20:20:00Z');
const untouched = new Proxy(
  {
    async acquire() {
      throw new Error('Unexpected credential acquisition');
    },
  },
  {
    get() {
      throw new Error('Unqualified authority access');
    },
  },
);

test('observed native origin needs a release that admits purchases and a valid server identity', () => {
  const qualified = resolve();
  assert(qualified);
  // The checkout channel and first supported order time; no store is pinned.
  assert.deepEqual(qualified.origin, {
    creatorAppId: 'gid://shopify/App/580111',
    supportedFrom: '2026-10-14T20:03:04Z',
  });
  assert.equal(qualified.appId, '123');
  assert.equal(qualified.appClientId, 'synthetic-client');
  assert.ok(Object.isFrozen(qualified));
  assert.ok(Object.isFrozen(qualified.origin));
  // A release that does not admit purchases has no qualification, whatever its version.
  assert.equal(resolve({ releaseProfile: { ...PRODUCTION, admitsPurchases: false } }), null);
  for (const appId of ['', '0', 'gid://shopify/App/123']) assert.equal(resolve({ appId }), null);
  for (const appClientId of ['', 'bad client', 'x'.repeat(129)]) assert.equal(resolve({ appClientId }), null);
});

test('another creator, ingress or pre-qualification history is refused without a look at the store', async () => {
  const qualification = resolve();
  assert(qualification);
  const baseline = durableCoreFixture({});
  const forbidden = {
    get() {
      throw new Error('Unqualified authority access');
    },
  };
  const core = {
    ...baseline,
    tenants: new Proxy(baseline.tenants, forbidden),
  };
  const port = admission.createProductionPurchaseAdmission({
    core,
    credentials: untouched,
    qualification,
    releaseProfile: PRODUCTION,
    clock: () => now,
  });
  const order = orderFixture({
    ...qualification.origin,
    createdAt: qualification.origin.supportedFrom,
    observedAt: now.toISOString(),
    checkoutOrigin: {
      creatorAppId: qualification.origin.creatorAppId,
      sourceName: 'web',
      checkoutTokenDigest: 'a'.repeat(64),
    },
  });
  assert(port);
  const origin = order.checkoutOrigin;
  assert(origin);
  for (const change of [
    { createdAt: '2026-10-14T20:03:03Z' },
    { checkoutOrigin: { ...origin, creatorAppId: 'gid://shopify/App/580112' } },
    { checkoutOrigin: { ...origin, sourceName: 'api' } },
    { checkoutOrigin: { ...origin, checkoutTokenDigest: null } },
  ])
    assert.equal(await port.admit({ order: orderFixture({ ...order, ...change }) }), null);
});
