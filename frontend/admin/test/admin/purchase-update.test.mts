import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PurchaseView } from '@insignia/contracts';
import { artworkRemoved, keepKnownNames } from '../../src/shared/purchase-update.ts';

const order = (change: (order: PurchaseView) => void = () => {}): PurchaseView => {
  const placement = (id: string, currentAssetId: string | null) => ({
    id,
    methodId: 'print',
    stepId: 'small',
    originalArtwork: { kind: 'deferred' as const, intentId: id },
    currentAssetId,
    currentExpiresAt: currentAssetId && '2027-01-10T00:00:00Z',
    expired: false,
  });
  const value: PurchaseView = {
    version: 'm8-purchase-v1',
    purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
    orderId: 'gid://shopify/Order/1',
    orderName: '#1001',
    orderCreatedAt: '2026-10-12T12:00:00Z',
    isTest: false,
    currency: 'EUR',
    exponent: 2,
    originalTotalMinor: '100',
    firstPaidAt: null,
    financialStatus: 'PENDING',
    cancelledAt: null,
    exceptions: [],
    artworkVersion: 1,
    artworkState: 'PENDING_ARTWORK',
    refunds: [],
    lines: [
      {
        orderLineId: 'line1',
        title: 'Shirt',
        variantTitle: 'Blue',
        productId: '1',
        variantId: '11',
        quantity: 1,
        unitPriceMinor: '100',
      },
    ],
    groups: [
      {
        index: 0,
        productId: '1',
        configRevisionId: 'r1',
        variants: [{ variantId: '11', quantity: 1 }],
        placements: [placement('front', 'logo'), placement('back', null)],
        geometry: {},
        presentation: null,
        imageUrls: {},
        payloadExpiresAt: '2027-01-12T00:00:00Z',
      },
    ],
    artworkEvents: [
      {
        eventId: 'event1',
        version: 1,
        kind: 'ATTACH',
        groupIndex: 0,
        placementId: 'front',
        assetId: 'logo',
        expiresAt: '2027-01-10T00:00:00Z',
        erasedAt: null,
      },
    ],
    timeZone: 'Europe/Amsterdam',
  };
  change(value);
  return value;
};
const front = (value: PurchaseView) => value.groups[0]!.placements[0]!;

test('names and time zone that Shopify does not give now stay; new ones replace them', () => {
  const busy = order((value) => {
    value.orderName = null;
    value.lines[0]!.title = null;
    value.lines[0]!.variantTitle = null;
    delete value.timeZone;
  });
  assert.deepEqual(keepKnownNames(busy, order()), order());
  assert.deepEqual(keepKnownNames(busy, null), busy);
  // A product without variants has a title and no variant name.
  const renamed = order((value) => {
    value.orderName = '#1002';
    value.lines[0]!.title = 'Mug';
    value.lines[0]!.variantTitle = null;
  });
  assert.deepEqual(keepKnownNames(renamed, order()), renamed);
});

test('lost artwork or design is a deletion; more, other or longer kept artwork is not', () => {
  const removals: Record<string, (value: PurchaseView) => void> = {
    'the order says so': (value) => (value.artworkState = 'ERASED'),
    'a design is gone': (value) => (value.groups = []),
    'a design lost its detail': (value) => (value.groups[0]!.geometry = null),
    'a placement is gone': (value) => value.groups[0]!.placements.shift(),
    'its artwork is gone': (value) => (front(value).currentAssetId = null),
    'its artwork expired': (value) => (front(value).expired = true),
    'its artwork goes sooner': (value) => (front(value).currentExpiresAt = '2027-01-09T00:00:00Z'),
    'the design goes sooner': (value) => (value.groups[0]!.payloadExpiresAt = '2027-01-11T00:00:00Z'),
    'an earlier file was erased': (value) => (value.artworkEvents[0]!.erasedAt = '2026-12-24T00:00:00Z'),
    'an earlier file is gone': (value) => (value.artworkEvents[0]!.assetId = null),
  };
  for (const [name, change] of Object.entries(removals))
    assert.equal(artworkRemoved(order(), order(change)), true, name);
  const additions: Record<string, (value: PurchaseView) => void> = {
    nothing: () => {},
    'a logo on the empty placement': (value) => (value.groups[0]!.placements[1]!.currentAssetId = 'second'),
    'another logo, kept shorter': (value) => {
      front(value).currentAssetId = 'other';
      front(value).currentExpiresAt = '2027-01-08T00:00:00Z';
    },
    'kept longer': (value) => (front(value).currentExpiresAt = '2027-03-01T00:00:00Z'),
    cancelled: (value) => (value.cancelledAt = '2026-12-24T00:00:00Z'),
  };
  for (const [name, change] of Object.entries(additions))
    assert.equal(artworkRemoved(order(), order(change)), false, name);
});
