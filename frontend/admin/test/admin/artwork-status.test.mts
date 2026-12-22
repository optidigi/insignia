import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PurchaseView } from '@insignia/contracts';
import { artworkStatus, orderMethods, parseArtworkFilter } from '../../src/shared/artwork-status.ts';

const now = Date.parse('2026-12-08T12:00:00.000Z');
const later = new Date(now + 7 * 86400000).toISOString();
const earlier = new Date(now - 1000).toISOString();

function order(
  state: PurchaseView['artworkState'],
  placement: { currentAssetId: string | null; currentExpiresAt: string | null } | null,
  payloadExpiresAt = later,
): PurchaseView {
  return {
    version: 'm8-purchase-v1',
    purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
    orderId: 'gid://shopify/Order/1',
    orderCreatedAt: '2026-12-01T12:00:00.000Z',
    isTest: false,
    currency: 'EUR',
    exponent: 2,
    originalTotalMinor: '1000',
    firstPaidAt: null,
    financialStatus: 'PAID',
    cancelledAt: null,
    exceptions: [],
    artworkVersion: 0,
    artworkState: state,
    refunds: [],
    lines: [
      {
        orderLineId: 'line1',
        productId: '111',
        variantId: '11',
        quantity: 1,
        unitPriceMinor: '1000',
        title: null,
        variantTitle: null,
      },
    ],
    groups: placement
      ? [
          {
            index: 0,
            productId: '111',
            configRevisionId: 'revision1',
            variants: [{ variantId: '11', quantity: 1 }],
            placements: [
              {
                id: 'front',
                methodId: 'print',
                stepId: 'small',
                originalArtwork: { kind: 'deferred', intentId: 'intent1' },
                ...placement,
                expired: false,
              },
            ],
            geometry: null,
            presentation: null,
            imageUrls: {},
            payloadExpiresAt,
          },
        ]
      : [],
    artworkEvents: [],
  } as PurchaseView;
}

test('an order whose design detail was erased has unavailable artwork, not needed artwork (#816)', () => {
  // Uninstall, privacy erasure and retention expiry remove the design detail; the read model then has no group.
  assert.equal(artworkStatus(order('ERASED', null), now), 'unavailable');
  // A lock is audit state: it does not bring erased design detail back.
  assert.equal(artworkStatus(order('ARTWORK_LOCKED', null), now), 'unavailable');
  // Design detail that expires while the page is open can no longer collect artwork either.
  assert.equal(
    artworkStatus(order('PENDING_ARTWORK', { currentAssetId: null, currentExpiresAt: null }, earlier), now),
    'unavailable',
  );
  assert.deepEqual(orderMethods(order('ERASED', null), now, 'Method unavailable'), ['Method unavailable']);
});

test('missing artwork the merchant can still collect stays needed; usable artwork stays complete', () => {
  assert.equal(
    artworkStatus(order('PENDING_ARTWORK', { currentAssetId: null, currentExpiresAt: null }), now),
    'needed',
  );
  // Erased current artwork with retained design detail can be replaced, so it is still needed.
  assert.equal(artworkStatus(order('ERASED', { currentAssetId: null, currentExpiresAt: null }), now), 'needed');
  assert.equal(
    artworkStatus(
      order('READY', { currentAssetId: '0829a06c-e8c5-40aa-9167-4fb47e443231', currentExpiresAt: later }),
      now,
    ),
    'complete',
  );
  // An order that was never matched to its design asks nobody for artwork the customer may well have supplied.
  assert.equal(artworkStatus({ ...order('PENDING_ARTWORK', null), lines: [] }, now), 'unavailable');
  // While the next automatic read can still match it, nothing final is said.
  assert.equal(artworkStatus({ ...order('PENDING_ARTWORK', null), lines: [], beingMatched: true }, now), 'checking');
});

test('a design with nothing left to make needs no artwork; the others still do', () => {
  const purchase = order('PENDING_ARTWORK', { currentAssetId: null, currentExpiresAt: null });
  const refunded = purchase.groups.map((group) => ({
    ...group,
    variants: group.variants.map((variant) => ({ ...variant, refundedQuantity: variant.quantity })),
  }));
  assert.equal(artworkStatus({ ...purchase, groups: refunded }, now), 'complete');
  assert.equal(artworkStatus({ ...purchase, groups: [...refunded, ...purchase.groups] }, now), 'needed');
});

test('order links keep the three artwork filters and map older state links', () => {
  assert.equal(parseArtworkFilter('unavailable'), 'unavailable');
  assert.equal(parseArtworkFilter('ERASED'), 'unavailable');
  assert.equal(parseArtworkFilter('PENDING_ARTWORK'), 'needed');
  assert.equal(parseArtworkFilter('READY'), 'complete');
  assert.equal(parseArtworkFilter('anything'), 'all');
});
