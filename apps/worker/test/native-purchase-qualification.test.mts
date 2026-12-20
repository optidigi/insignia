import assert from 'node:assert/strict';
import test from 'node:test';
import { RUNTIME_RELEASE_PROFILES } from '@insignia/shopify';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import * as admission from '../dist/purchase-admission.js';
import { createPurchaseReleasePreparation } from '../dist/purchase-release.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { orderFixture } from './support/order-fixture.mts';

const input = { appId: '123', appClientId: 'synthetic-client', releaseProfile: PRODUCTION };
const resolve = (changes: Partial<Parameters<typeof admission.resolveNativePurchaseQualification>[0]> = {}) =>
  admission.resolveNativePurchaseQualification({ ...input, ...changes });

function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}
const now = new Date('2026-10-14T20:20:00Z');
const untouched = new Proxy(
  {
    async acquire() {
      throw new Error('Unexpected credential acquisition');
    },
    async collect() {
      throw new Error('Unexpected release collection');
    },
  },
  {
    get() {
      throw new Error('Unqualified authority access');
    },
  },
);

test('observed native origin binds only the closed release profile and validated server identity', () => {
  const qualified = resolve();
  assert(qualified);
  assert.equal(qualified.activeVersionRef, PRODUCTION.activeVersionRef);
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

for (const releaseProfile of RUNTIME_RELEASE_PROFILES)
  test(`${releaseProfile.name}: keeps the qualified origin but still requires independent release evidence`, async () => {
    const qualification = resolve({ releaseProfile });
    assert(qualification);
    assert.equal(qualification.activeVersionRef, releaseProfile.activeVersionRef);
    assert.deepEqual(qualification.origin, resolve()?.origin);
    const port = admission.createProductionPurchaseAdmission({
      core: durableCoreFixture({
        tenants: {
          getActiveProviderScope: async (scope) => ({
            ...scope,
            shopDomain: 'synthetic.myshopify.com',
            shopifyShopId: '101',
          }),
        },
        trustedReleaseRecords: { read: async () => null },
      }),
      credentials: untouched,
      qualification,
      releaseProfile: releaseProfile.name,
      clock: () => now,
    });
    assert.ok(port);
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
    assert.equal(await port.admit({ order }), null);
  });

test('native origin qualification never supplies missing independent release authority', async () => {
  const qualification = resolve();
  assert(qualification);
  const reads: Parameters<ReturnType<typeof durableCoreFixture>['trustedReleaseRecords']['read']>[0][] = [];
  const core = durableCoreFixture({
    tenants: {
      getActiveProviderScope: async (scope) => ({
        ...scope,
        shopDomain: 'synthetic.myshopify.com',
        shopifyShopId: '101',
      }),
    },
    trustedReleaseRecords: {
      read: async (request) => {
        reads.push(request);
        return null;
      },
    },
  });
  const port = admission.createProductionPurchaseAdmission({
    core,
    credentials: untouched,
    qualification,
    releaseProfile: input.releaseProfile.name,
    clock: () => now,
  });
  assert.ok(port);
  assert.ok(
    createPurchaseReleasePreparation({
      core,
      collector: untouched,
      qualification,
      releaseProfile: input.releaseProfile.name,
    }),
  );
  const order = orderFixture({
    ...qualification.origin,
    createdAt: '2026-10-14T20:03:04Z',
    observedAt: now.toISOString(),
    checkoutOrigin: {
      creatorAppId: qualification.origin.creatorAppId,
      sourceName: 'web',
      checkoutTokenDigest: 'a'.repeat(64),
    },
  });
  assert.equal(await port.admit({ order }), null);
  assert.equal(reads.length, 1);
  assert.equal(required(reads[0]).expectedActiveAppVersionRef, qualification.activeVersionRef);
  assert.equal(required(reads[0]).scope.appClientId, input.appClientId);
});

test('other installations, creator, ingress and pre-qualification history cannot use the observed origin', async () => {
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
    trustedReleaseRecords: new Proxy(baseline.trustedReleaseRecords, forbidden),
  };
  const port = admission.createProductionPurchaseAdmission({
    core,
    credentials: untouched,
    qualification,
    releaseProfile: input.releaseProfile.name,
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
    { shopId: 'another-tenant' },
    { installationGeneration: '2' },
    { createdAt: '2026-10-14T20:03:03Z' },
    { checkoutOrigin: { ...origin, creatorAppId: 'gid://shopify/App/580112' } },
    { checkoutOrigin: { ...origin, sourceName: 'api' } },
    { checkoutOrigin: { ...origin, checkoutTokenDigest: null } },
  ])
    assert.equal(await port.admit({ order: orderFixture({ ...order, ...change }) }), null);
});
