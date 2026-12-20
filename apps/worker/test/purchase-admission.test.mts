import assert from 'node:assert/strict';
import test from 'node:test';
import { PRODUCTION, STAGING } from '../../../scripts/release/profile-fixture.mts';
import { createProductionPurchaseAdmission } from '../dist/purchase-admission.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { orderFixture } from './support/order-fixture.mts';

function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}
const now = new Date('2026-10-13T12:00:00.000Z');
const qualification = {
  origin: {
    creatorAppId: 'gid://shopify/App/77',
    supportedFrom: '2026-10-13T11:00:00Z',
  },
  appId: '123',
  appClientId: 'synthetic-client',
  activeVersionRef: PRODUCTION.activeVersionRef,
};
test('qualified server composition uses the existing scoped release reader and refuses missing authority', async () => {
  const reads: Parameters<ReturnType<typeof durableCoreFixture>['trustedReleaseRecords']['read']>[0][] = [];
  const credentials = {
    acquire: async () => {
      throw new Error('No provider request before release authority');
    },
  };
  const core = durableCoreFixture({
    tenants: {
      getActiveProviderScope: async () => ({
        shopId: 'synthetic',
        installationGeneration: '1',
        shopDomain: 'synthetic.myshopify.com',
        shopifyShopId: '101',
      }),
    },
    trustedReleaseRecords: {
      read: async (input) => {
        reads.push(input);
        return null;
      },
    },
  });
  const port = createProductionPurchaseAdmission({
    core,
    credentials,
    qualification,
    releaseProfile: PRODUCTION.name,
    clock: () => now,
  });
  assert.ok(port);
  assert.equal(
    await port.admit({
      order: orderFixture({
        shopId: 'synthetic',
        installationGeneration: '1',
        createdAt: '2026-10-13T11:30:00Z',
        observedAt: now.toISOString(),
        checkoutOrigin: {
          creatorAppId: 'gid://shopify/App/77',
          sourceName: 'web',
          checkoutTokenDigest: 'a'.repeat(64),
        },
      }),
    }),
    null,
  );
  assert.deepEqual(reads, [
    {
      scope: { shopId: 'synthetic', installationGeneration: '1', appClientId: 'synthetic-client' },
      expectedActiveAppVersionRef: PRODUCTION.activeVersionRef,
      now,
    },
  ]);
});
test('missing native qualification leaves admission absent without touching any capability', () => {
  const core = new Proxy(durableCoreFixture({}), {
    get() {
      throw new Error('Unqualified capability access');
    },
  });
  assert.equal(
    createProductionPurchaseAdmission({
      core,
      credentials: {
        async acquire() {
          throw new Error('Unqualified credential access');
        },
      },
      qualification: null,
      releaseProfile: PRODUCTION.name,
    }),
    undefined,
  );
  assert.equal(
    createProductionPurchaseAdmission({
      core,
      credentials: {
        async acquire() {
          throw new Error('Unqualified credential access');
        },
      },
      releaseProfile: PRODUCTION.name,
    }),
    undefined,
  );
});

test('M8 admission release target must match native qualification and still independently read evidence', async () => {
  const reads: Parameters<ReturnType<typeof durableCoreFixture>['trustedReleaseRecords']['read']>[0][] = [];
  const core = durableCoreFixture({
    tenants: {
      getActiveProviderScope: async () => ({
        shopId: 'synthetic',
        installationGeneration: '1',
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
  const credentials = {
    acquire: async () => {
      throw new Error('No provider authority');
    },
  };
  assert.equal(
    createProductionPurchaseAdmission({
      core,
      credentials,
      qualification,
      releaseProfile: STAGING.name,
      clock: () => now,
    }),
    undefined,
  );
  const port = createProductionPurchaseAdmission({
    core,
    credentials,
    qualification: { ...qualification, activeVersionRef: STAGING.activeVersionRef },
    releaseProfile: STAGING.name,
    clock: () => now,
  });
  assert.ok(port);
  assert.equal(
    await port.admit({
      order: orderFixture({
        shopId: 'synthetic',
        installationGeneration: '1',
        createdAt: '2026-10-13T11:30:00Z',
        observedAt: now.toISOString(),
        checkoutOrigin: {
          creatorAppId: 'gid://shopify/App/77',
          sourceName: 'web',
          checkoutTokenDigest: 'a'.repeat(64),
        },
      }),
    }),
    null,
  );
  assert.equal(reads.length, 1);
  assert.equal(required(reads[0]).expectedActiveAppVersionRef, STAGING.activeVersionRef);
});
