import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PurchaseView } from '@insignia/contracts';
import { createRichPurchasePreviewFixtures } from '../../examples/admin/support/purchase-preview-fixtures.mts';
import { homeOrdersFromResponse } from '../../src/shared/merchant-home-source.ts';
import {
  assertProductionSheetAvailable,
  holdForPlacements,
  productionOrderWarnings,
} from '../../src/shared/production-sheet.ts';
import { PurchaseListViewSchema } from '../../src/shared/purchase-presentation.ts';

const now = '2026-12-22T13:00:00.000Z';
const later = new Date(Date.now() + 7 * 86400000).toISOString();

/** Two units of one design were paid; `refunded` units came off with a refund that names them. */
function order(refunded: number, change: Partial<PurchaseView> = {}): PurchaseView {
  const counted = refunded ? { refundedQuantity: refunded } : {};
  return {
    version: 'm8-purchase-v1',
    purchaseId: 'd841ee12-2075-4101-b3bc-429ad31a4059',
    orderId: 'gid://shopify/Order/1',
    orderCreatedAt: now,
    isTest: false,
    currency: 'USD',
    exponent: 2,
    originalTotalMinor: '122500',
    firstPaidAt: now,
    financialStatus: refunded === 2 ? 'REFUNDED' : refunded ? 'PARTIALLY_REFUNDED' : 'PAID',
    cancelledAt: null,
    exceptions: [],
    artworkVersion: 0,
    artworkState: 'READY',
    refunds: refunded ? [refund(refunded)] : [],
    lines: [
      { orderLineId: 'line1', productId: '111', variantId: '11', quantity: 2, unitPriceMinor: '61250', ...counted },
    ],
    groups: [
      {
        index: 0,
        productId: '111',
        configRevisionId: 'revision1',
        variants: [{ variantId: '11', quantity: 2, ...counted }],
        placements: [
          {
            id: 'front',
            methodId: 'print',
            stepId: 'small',
            originalArtwork: { kind: 'deferred', intentId: 'intent1' },
            currentAssetId: 'asset1',
            currentExpiresAt: later,
            expired: false,
          },
        ],
        geometry: null,
        presentation: null,
        imageUrls: {},
        payloadExpiresAt: later,
      },
    ],
    artworkEvents: [],
    ...change,
  };
}
const refund = (quantity: number, refundId = 'refund1', lineId = 'line1') => ({
  refundId,
  occurredAt: now,
  currency: 'USD',
  amountMinor: String(61250 * (quantity || 1)),
  lines: quantity ? [{ lineId, quantity, amountMinor: String(61250 * quantity) }] : [],
});
const held = (purchase: PurchaseView, archive = false) =>
  productionOrderWarnings(purchase, archive).some((warning) => warning.code === 'paymentReview');

test('a refund that names its units leaves no hold: the sheet says what is left to make', () => {
  assert.equal(held(order(0)), false);
  assert.equal(held(order(1)), false);
  assert.equal(held(order(1), true), false);
  assert.equal(held(order(2)), false, 'the sheet of a fully refunded design says not to make it');
  assert.equal(held(order(2), true), true, 'a ZIP has the files of a refunded design but no counts');
  const plain = order(0, { financialStatus: 'PARTIALLY_REFUNDED', refunds: [refund(1, 'refund1', 'plain')] });
  assert.equal(held(plain), false, 'the refunded unit was another item of the order');
});

test('an order Shopify calls paid has no hold, also without a saved payment date', () => {
  assert.equal(held(order(0, { firstPaidAt: null })), false);
});

test('the hold stays while the payment or a refund leaves a doubt', () => {
  const doubts: Record<string, PurchaseView> = {
    unpaid: order(0, { financialStatus: 'PENDING', firstPaidAt: null }),
    'payment not verified': order(1, { firstPaidAt: null }),
    'all money returned without naming a unit': order(0, { financialStatus: 'REFUNDED', refunds: [refund(0)] }),
    'an amount whose money has not moved': order(0, { refunds: [refund(0)] }),
    'an amount after only a deposit': order(0, {
      firstPaidAt: null,
      financialStatus: 'PARTIALLY_REFUNDED',
      refunds: [refund(0)],
    }),
    'the money has not moved': order(1, { financialStatus: 'PAID' }),
    'all money returned with a unit left': order(1, { financialStatus: 'REFUNDED' }),
    'partly refunded without a refund record': order(0, { financialStatus: 'PARTIALLY_REFUNDED' }),
    'units not in the counts, as under review': order(0, {
      financialStatus: 'PARTIALLY_REFUNDED',
      refunds: [refund(1)],
    }),
    'units counted on the line but not in the design the sheet prints': {
      ...order(1),
      groups: order(0).groups,
    },
    'more units refunded than counted': order(1, { refunds: [refund(1), refund(1, 'refund2')] }),
  };
  for (const [doubt, purchase] of Object.entries(doubts)) assert.equal(held(purchase), true, doubt);
});

test('a refund of only an amount is named with its sum, and changes nothing about what to make', () => {
  const amount = (minor: string, refundId = 'amount1') => ({ ...refund(0, refundId), amountMinor: minor });
  const said = (purchase: PurchaseView, archive = false, locale = 'en') =>
    productionOrderWarnings(purchase, archive, locale).map(({ code, message }) => [code, message.args[0]]);
  const partly = (refunds: PurchaseView['refunds'], change: Partial<PurchaseView> = {}) =>
    order(0, { financialStatus: 'PARTIALLY_REFUNDED', refunds, ...change });
  assert.deepEqual(said(partly([amount('500')])), [['amountRefunded', { amount: '$5.00' }]]);
  assert.deepEqual(said(partly([amount('500'), amount('250', 'amount2')])), [['amountRefunded', { amount: '$7.50' }]]);
  assert.deepEqual(said(partly([{ ...amount('500'), currency: 'JPY' }], { exponent: 0 })), [
    ['amountRefunded', { amount: '¥500' }],
  ]);
  // Beside a unit that was refunded on its own: the lower number and the amount. One refund with both prints no line.
  assert.deepEqual(said(order(1, { refunds: [refund(1), amount('500')] })), [['amountRefunded', { amount: '$5.00' }]]);
  assert.deepEqual(said(order(1, { refunds: [{ ...refund(1), amountMinor: '61750' }] })), []);
  // A ZIP file has no line, and no hold either.
  assert.deepEqual(
    productionOrderWarnings(partly([amount('500')]), true).filter(({ archiveMessage }) => archiveMessage),
    [],
  );
  // Never beside a hold.
  const holds: [Partial<PurchaseView>, string][] = [
    [{ cancelledAt: now }, 'orderCancelled'],
    [{ financialStatus: 'REFUNDED' }, 'paymentReview'],
    [{ orderEditedAt: now }, 'paymentReview'],
  ];
  for (const [change, code] of holds) {
    const codes: string[] = productionOrderWarnings(partly([amount('500')], change)).map((warning) => warning.code);
    assert.ok(codes.includes(code) && !codes.includes('amountRefunded'), code);
  }
  const undrawn = holdForPlacements(holdForPlacements(productionOrderWarnings(partly([amount('500')]))));
  assert.deepEqual(
    undrawn.map(({ code }) => code),
    ['placementPreviewUnavailable'],
  );
});

test('an edited order has no hold once paid; money due or money sent back keeps it', () => {
  const edited = (change: Partial<PurchaseView> = {}) => order(0, { orderEditedAt: now, ...change });
  const removal = { ...refund(1), amountMinor: '0' };
  assert.equal(held(edited()), false);
  assert.equal(held(edited({ firstPaidAt: null, refunds: [removal] })), false, 'units removed, no money moved');
  assert.equal(held(edited({ financialStatus: 'PARTIALLY_PAID' })), true, 'money due');
  assert.equal(held(edited({ financialStatus: 'PENDING' })), true);
  assert.equal(held(edited({ financialStatus: 'PARTIALLY_REFUNDED', refunds: [refund(1)] })), true);
  assert.equal(held(edited({ refunds: [refund(1)] })), true, 'the money has not moved');
  assert.equal(
    held(edited({ orderEditedAt: null, quantitiesUnread: true }), true),
    true,
    'a ZIP file with unread counts',
  );
});

test('the sheet says when the order was edited, in the shop’s time zone, and refuses counts Shopify did not confirm', () => {
  const edited = order(0, { orderEditedAt: '2026-10-20T23:30:00.000Z', timeZone: 'Europe/Amsterdam' });
  const [warning] = productionOrderWarnings(edited, false, 'en-GB');
  assert.deepEqual(
    [warning?.code, warning?.tone, warning?.message],
    [
      'orderEdited',
      'informational',
      { key: 'exports:productionSheet.warnings.orderEdited', args: [{ date: '21 Oct 2026' }] },
    ],
  );
  assert.doesNotThrow(() => assertProductionSheetAvailable(edited, Date.parse(now)));
  for (const change of [{ quantitiesUnread: true as const }, { quantitiesUnread: true as const, orderEditedAt: null }])
    assert.throws(() => assertProductionSheetAvailable(order(0, change), Date.parse(now)), {
      code: 'quantitiesUnread',
    });
});

test('Home counts what is left and asks no artwork for a refunded design', () => {
  const list = PurchaseListViewSchema.parse(createRichPurchasePreviewFixtures()['/api/purchases/v1']);
  const home = (purchase: PurchaseView) => homeOrdersFromResponse({ ...list, items: [purchase] }).items[0];
  const missing = (purchase: PurchaseView) => ({
    ...purchase,
    groups: purchase.groups.map((group) => ({
      ...group,
      placements: group.placements.map((placement) => ({
        ...placement,
        currentAssetId: null,
        currentExpiresAt: null,
      })),
    })),
  });
  assert.deepEqual([home(order(0))?.itemCount, home(order(0))?.refunded], [2n, undefined]);
  assert.deepEqual([home(order(1))?.itemCount, home(order(1))?.refunded], [1n, true]);
  assert.equal(home(missing(order(1)))?.status, 'artwork-needed');
  assert.equal(home(missing(order(2)))?.itemCount, 0n);
  assert.equal(home(missing(order(2)))?.status, undefined);
  assert.equal(home({ ...order(2), groups: [], artworkState: 'ERASED' })?.status, undefined, 'also once erased');
});
