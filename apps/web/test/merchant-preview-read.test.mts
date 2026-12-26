import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ArtworkStorage, MerchantPreviewRecord } from '@insignia/application';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import { createFrozenPreviewReader } from '../src/server/merchant-preview/read.ts';
import {
  actorFixture,
  buyerFixture,
  coreFixture,
  effectiveRevision,
  purchaseRecord,
  record,
  required,
} from './http-fixtures.mts';

const now = new Date('2026-10-15T05:00:00Z');
const scope = { shopId: 'tenant-a', installationGeneration: '1' };
const geometry: GeometryV1 = {
  version: 'm5-geometry-v1',
  views: [
    { id: 'front', image: { revisionId: 'product_42', width: 600, height: 800 }, variantImages: [], placements: [] },
  ],
  steps: [],
};
const row: MerchantPreviewRecord = {
  ...scope,
  assetId: 'ea49c7f9-e500-42bb-9c73-359c834b4ea0',
  productId: '42',
  imageRevisionId: 'product_42',
  state: 'USABLE',
  claimId: null,
  previewKey: 'previews/merchant-previews/tenant-a/1/ea49c7f9-e500-42bb-9c73-359c834b4ea0.png',
  originalKey: 'originals/merchant.png',
  collectedAt: now,
  abandonAt: new Date(+now + 300000),
  manifest: {
    version: 'm6-inspection-v1',
    mimeType: 'image/png',
    byteLength: 3,
    sha256: 'a'.repeat(64),
    previewSha256: 'b'.repeat(64),
    previewByteLength: 8,
    width: 600,
    height: 800,
  },
};
test('frozen preview reader signs only the exact revision-bound derivative without reading a current catalog', async () => {
  const reads: unknown[] = [],
    signs: unknown[] = [];
  const read = createFrozenPreviewReader({
    store: {
      async getForRevision(authority, target) {
        reads.push({ authority, target });
        return [row];
      },
    },
    storage: {
      async presignRead(input) {
        signs.push(input);
        return 'https://private.example/frozen.png';
      },
    },
    clock: () => now,
  });
  assert.deepEqual(await read(scope, { productId: '42', revisionId: 'revision-a', geometry }), {
    product_42: 'https://private.example/frozen.png',
  });
  assert.deepEqual(reads, [{ authority: scope, target: { productId: '42', revisionId: 'revision-a' } }]);
  assert.deepEqual(signs, [{ key: row.previewKey, expiresAt: new Date('2026-10-15T05:01:00Z') }]);
});

test('frozen previews recover after a profile load failure and keep photos whose signing succeeds', async () => {
  const rows = ['unavailable-profile', 'first-photo', 'unavailable-photo', 'last-photo'].map(
    (imageRevisionId, index) => {
      const assetId = `ea49c7f9-e500-42bb-9c73-359c834b4ea${index}`;
      return {
        ...row,
        assetId,
        imageRevisionId,
        previewKey: `previews/merchant-previews/tenant-a/1/${assetId}.png`,
      };
    },
  );
  const photos: GeometryV1 = {
    ...geometry,
    views: rows.map(({ imageRevisionId }) => ({
      id: imageRevisionId,
      image: { revisionId: imageRevisionId, width: 600, height: 800 },
      variantImages: [],
      placements: [],
    })),
  };
  let profileAvailable = false;
  const read = createFrozenPreviewReader({
    store: { getForRevision: async () => [{ ...row, productId: 'other' }, ...rows] },
    storage: async () => {
      if (!profileAvailable) {
        profileAvailable = true;
        throw Error('Profile unavailable');
      }
      return {
        async presignRead({ key }) {
          if (key === rows[2]?.previewKey) throw Error('Photo unavailable');
          return `https://private.example/${key}`;
        },
      };
    },
    clock: () => now,
  });
  assert.deepEqual(await read(scope, { productId: '42', revisionId: 'revision-a', geometry: photos }), {
    'first-photo': `https://private.example/${required(rows[1]).previewKey}`,
    'last-photo': `https://private.example/${required(rows[3]).previewKey}`,
  });
});

test('buyer configuration uses the server-selected immutable revision rather than current catalog image URLs', async () => {
  const { createBuyerServices } = await import('../src/server/buyer/service.ts');
  const seen: {
    authority: Parameters<ReturnType<typeof createFrozenPreviewReader>>[0];
    target: Parameters<ReturnType<typeof createFrozenPreviewReader>>[1];
  }[] = [];
  const services = createBuyerServices({
    storeConversions: async () => [],
    core: coreFixture({
      buyers: {},
      acceptedQuotes: {
        getEffective: async () => ({
          ...effectiveRevision(),
          config: {
            ...effectiveRevision().config,
            revisionId: 'revision-a',
            revisionContentHash: 'a'.repeat(64),
            methods: [],
            placements: [],
            productionOptions: [],
          },
        }),
      },
      configs: {
        getRevisionGeometry: async () => ({
          version: 'm5-geometry-v1',
          contentHash: 'a'.repeat(64),
          mode: 'optional',
          value: geometry,
        }),
        getRevisionPresentation: async () => ({ version: 'm5-presentation-v1', labels: {} }),
      },
    }),
    guest: buyerFixture({ guest: { resolve: async () => ({ ...scope, productId: '42' }) } }).guest,
    catalog: async () => ({
      variants: [{ id: '7', label: 'Blue', available: true }],
      imageUrls: { product_42: 'https://cdn.example/current-changed.png' },
    }),

    ports: () => {
      throw Error('No quote write in read');
    },
    previewImages: async (authority, target) => {
      seen.push({ authority, target });
      return { product_42: 'https://private.example/frozen.png' };
    },
  });
  const config = await services.config(new Request('https://app.example/config'));
  assert.deepEqual(config.imageUrls, { product_42: 'https://private.example/frozen.png' });
  assert.equal(required(seen[0]).target.revisionId, 'revision-a');
  assert.deepEqual(required(seen[0]).target.geometry, geometry);
  assert.equal(required(config.variants[0]).id, '7');
});

test('merchant purchase projection reads the purchased revision and caps URLs at its private payload deadline', async () => {
  const { createPurchaseServices } = await import('../src/server/purchase/service.ts');
  const seen: {
    authority: Parameters<ReturnType<typeof createFrozenPreviewReader>>[0];
    target: Parameters<ReturnType<typeof createFrozenPreviewReader>>[1];
  }[] = [];
  const historicalGeometry = structuredClone(geometry);
  required(historicalGeometry.views[0]).variantImages = [
    { variantId: 'variant_7', image: { revisionId: 'product_42', width: 600, height: 800 } },
  ];
  const purchase = purchaseRecord({
    purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
    orderId: 'gid://shopify/Order/1',
    orderCreatedAt: now.toISOString(),
    isTest: true,
    currency: 'USD',
    originalTotalMinor: '100',
    firstPaidAt: null,
    artworkVersion: 0,
    artworkState: 'PENDING_ARTWORK',
    refunds: [],
    artworkEvents: [],
    observations: [],
    bindings: [
      {
        quoteId: 'quote',
        authorizationSetId: 'set',
        economics: {},
        erasedAt: null,
        installationEndedAt: null,
        erasedForCustomer: false,
        lines: [],
        payloadCollectedAt: '2026-10-08T05:00:30Z',
        payloadExpiresAt: '2026-10-15T05:00:30Z',
        designPayload: {
          version: 'm8-purchase-design-v1',
          collectedAt: now.toISOString(),
          request: {
            ...scope,
            idempotencyKey: 'retained',
            country: 'US',
            marketId: '42',
            capacity: { ordinaryLineCount: 0, inputBytes: 100 },
            groups: [
              {
                group: {
                  version: 'm2-customization-group-v1',
                  shopId: scope.shopId,
                  revisionContentHash: 'a'.repeat(64),
                  productId: '42',
                  configRevisionId: 'revision-a',
                  variants: [{ variantId: '7', quantity: 1 }],
                  design: { placements: [], options: [] },
                },
              },
            ],
          },
          revisions: [
            { revisionId: 'revision-a', published: null, geometry: { value: historicalGeometry }, presentation: null },
          ],
        },
      },
    ],
  });
  const services = createPurchaseServices({
    core: coreFixture({ purchases: { get: async () => purchase } }),
    appOrigin: 'https://app.example',
    authenticate: async () => null,
    clock: () => now,
    previewImages: async (authority, target) => {
      seen.push({ authority, target });
      return { product_42: 'https://private.example/purchased.png' };
    },
  });
  const view = await services.get(
    actorFixture({
      tenantShopId: 'tenant-a',
      installationGeneration: '1',
      expiresAtMs: now.getTime() + 60_000,
      canReadOrders: true,
      canReadArtwork: true,
    }),
    purchase.purchaseId,
  );
  assert.deepEqual(required(required(view).groups[0]).imageUrls, {
    product_42: 'https://private.example/purchased.png',
  });
  assert.equal(required(seen[0]).target.revisionId, 'revision-a');
  assert.equal(required(required(seen[0]).target.retainUntil).toISOString(), '2026-10-15T05:00:30.000Z');
  assert.deepEqual(required(seen[0]).authority, { ...scope, kind: 'merchant' });
  const projected = record(required(required(view).groups[0]).geometry);
  assert.ok(Array.isArray(projected.views));
  const firstView = record(projected.views[0]);
  assert.ok(Array.isArray(firstView.variantImages));
  assert.equal(record(firstView.variantImages[0]).variantId, '7');
  assert.equal(
    required(required(historicalGeometry.views[0]).variantImages[0]).variantId,
    'variant_7',
    'stored snapshot remains unchanged',
  );
});

test('missing, mismatched and unavailable frozen images remain absent instead of borrowing live imagery or object keys', async () => {
  const changes: Partial<MerchantPreviewRecord>[] = [
    { shopId: 'other' },
    { installationGeneration: '2' },
    { productId: '99' },
    { state: 'WRITING' },
    { state: 'DELETING' },
    { claimId: 'unresolved' },
    { manifest: null },
    { previewKey: 'previews/customer-private.png' },
    { imageRevisionId: 'variant_7' },
    { manifest: { ...required(row.manifest), width: 601 } },
  ];
  for (const change of changes) {
    let signs = 0;
    const read = createFrozenPreviewReader({
      store: { getForRevision: async () => [{ ...row, ...change }] },
      storage: {
        presignRead: async () => {
          signs++;
          return 'https://private.example/forbidden.png';
        },
      },
      clock: () => now,
    });
    assert.deepEqual(await read(scope, { productId: '42', revisionId: 'revision-a', geometry }), {});
    assert.equal(signs, 0);
  }
  const read = createFrozenPreviewReader({
    store: { getForRevision: async () => [row] },
    storage: {
      presignRead: async () => {
        throw Error('Storage unavailable');
      },
    },
    clock: () => now,
  });
  assert.deepEqual(await read(scope, { productId: '42', revisionId: 'revision-a', geometry }), {});
});

test('preview links cannot extend the retained purchase payload lifetime and expired payloads perform no lookup', async () => {
  let lookups = 0;
  const signed: Parameters<ArtworkStorage['presignRead']>[0][] = [];
  const read = createFrozenPreviewReader({
    store: {
      getForRevision: async () => {
        lookups++;
        return [row];
      },
    },
    storage: {
      presignRead: async (input) => {
        signed.push(input);
        return 'https://private.example/frozen.png';
      },
    },
    clock: () => now,
  });
  await read(scope, { productId: '42', revisionId: 'revision-a', geometry, retainUntil: new Date(+now + 30000) });
  assert.equal(required(signed[0]).expiresAt.toISOString(), '2026-10-15T05:00:30.000Z');
  assert.deepEqual(await read(scope, { productId: '42', revisionId: 'revision-a', geometry, retainUntil: now }), {});
  assert.equal(lookups, 1);
});

test('a historical revision without captured bindings stays unavailable and never requests a storage URL', async () => {
  const read = createFrozenPreviewReader({
    store: { getForRevision: async () => [] },
    storage: {
      presignRead: async () => {
        throw Error('No image authority');
      },
    },
    clock: () => now,
  });
  assert.deepEqual(await read(scope, { productId: '42', revisionId: 'old-without-capture', geometry }), {});
});

test('an optional preview lookup failure degrades through buyer and purchase projections without changing their authority', async () => {
  const { createBuyerServices } = await import('../src/server/buyer/service.ts');
  const { createPurchaseServices } = await import('../src/server/purchase/service.ts');
  const previewImages = createFrozenPreviewReader({
    store: {
      getForRevision: async () => {
        throw Error('Preview read unavailable');
      },
    },
    storage: {
      presignRead: async () => {
        throw Error('No storage authority obtained');
      },
    },
    clock: () => now,
  });
  const buyer = createBuyerServices({
    storeConversions: async () => [],
    core: coreFixture({
      buyers: {},
      acceptedQuotes: {
        getEffective: async () => ({
          ...effectiveRevision(),
          config: {
            ...effectiveRevision().config,
            revisionId: 'revision-a',
            revisionContentHash: 'a'.repeat(64),
            methods: [],
            placements: [],
            productionOptions: [],
          },
        }),
      },
      configs: {
        getRevisionGeometry: async () => ({
          version: 'm5-geometry-v1',
          contentHash: 'a'.repeat(64),
          mode: 'optional',
          value: geometry,
        }),
        getRevisionPresentation: async () => ({ version: 'm5-presentation-v1', labels: {} }),
      },
    }),
    guest: buyerFixture({ guest: { resolve: async () => ({ ...scope, productId: '42' }) } }).guest,
    catalog: async () => ({
      variants: [{ id: '7', label: 'Blue', available: true }],
      imageUrls: { product_42: 'https://cdn.example/current.png' },
    }),

    ports: () => {
      throw Error('No quote write');
    },
    previewImages,
  });
  const config = await buyer.config(new Request('https://app.example/config'));
  assert.equal(config.ready, true);
  assert.deepEqual(config.imageUrls, {});
  const purchase = createPurchaseServices({
    core: coreFixture({
      purchases: {
        get: async () =>
          purchaseRecord({
            purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
            orderId: 'gid://shopify/Order/1',
            orderCreatedAt: now.toISOString(),
            isTest: true,
            currency: 'USD',
            originalTotalMinor: '100',
            firstPaidAt: null,
            artworkVersion: 0,
            artworkState: 'PENDING_ARTWORK',
            refunds: [],
            artworkEvents: [],
            observations: [],
            bindings: [
              {
                quoteId: 'quote',
                authorizationSetId: 'set',
                economics: {},
                erasedAt: null,
                installationEndedAt: null,
                erasedForCustomer: false,
                lines: [],
                payloadCollectedAt: '2026-10-08T05:00:30Z',
                payloadExpiresAt: '2026-10-15T05:00:30Z',
                designPayload: {
                  version: 'm8-purchase-design-v1',
                  collectedAt: now.toISOString(),
                  request: {
                    ...scope,
                    idempotencyKey: 'retained',
                    country: 'US',
                    marketId: '42',
                    capacity: { ordinaryLineCount: 0, inputBytes: 100 },
                    groups: [
                      {
                        group: {
                          version: 'm2-customization-group-v1',
                          shopId: scope.shopId,
                          revisionContentHash: 'a'.repeat(64),
                          productId: '42',
                          configRevisionId: 'revision-a',
                          variants: [{ variantId: '7', quantity: 1 }],
                          design: { placements: [], options: [] },
                        },
                      },
                    ],
                  },
                  revisions: [
                    { revisionId: 'revision-a', published: null, geometry: { value: geometry }, presentation: null },
                  ],
                },
              },
            ],
          }),
      },
    }),
    appOrigin: 'https://app.example',
    authenticate: async () => null,
    previewImages,
    clock: () => now,
  });
  const view = await purchase.get(
    actorFixture({
      tenantShopId: 'tenant-a',
      installationGeneration: '1',
      expiresAtMs: now.getTime() + 60_000,
      canReadOrders: true,
      canReadArtwork: true,
    }),
    'd841ee12-2075-4101-b3bc-429ad31a4059',
  );
  assert.deepEqual(required(required(view).groups[0]).imageUrls, {});
  assert.equal(required(view).originalTotalMinor, '100');
});
