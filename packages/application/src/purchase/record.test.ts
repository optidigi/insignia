import { describe, expect, it } from 'vitest';
import type { PurchaseBinding, PurchaseObservation, VerifiedOrder } from './model.js';
import {
  currentQuantities,
  isOrdinaryOrder,
  orderCarriesBinding,
  purchaseInstallation,
  purchaseOutcome,
  type RecordedPurchase,
} from './record.js';

type OrderLine = VerifiedOrder['lines'][number];
const marker = [{ key: '_insignia_line_v3', value: 'carrier' }];
const line = (id: string, change: Partial<OrderLine> = {}): OrderLine => ({
  lineId: `gid://shopify/LineItem/${id}`,
  productId: 'gid://shopify/Product/9',
  variantId: `gid://shopify/ProductVariant/${id}`,
  quantity: 2,
  currentQuantity: 2,
  originalUnitPriceMinor: '500',
  sellingPlanId: null,
  attributes: marker,
  ...change,
});
/** The order as bought: two customized lines, read by installation 2. */
const order = (change: Partial<VerifiedOrder> = {}): VerifiedOrder => ({
  shopId: 'shop',
  installationGeneration: '2',
  orderId: 'gid://shopify/Order/1',
  createdAt: '2026-10-13T10:00:00.000Z',
  updatedAt: '2026-10-13T10:00:00.000Z',
  observedAt: '2026-10-13T10:01:00.000Z',
  currency: 'EUR',
  country: null,
  marketId: null,
  contextVerified: false,
  totalPriceMinor: '2000',
  test: false,
  edited: false,
  sourceApiVersion: '2026-07',
  complete: true,
  financialStatus: 'PAID',
  cancelledAt: null,
  lines: [line('1'), line('2')],
  transactions: [],
  refunds: [],
  ...change,
});
const boundLine = (index: number, change: Partial<PurchaseBinding['lines'][number]> = {}) => ({
  orderLineId: `gid://shopify/LineItem/${index + 1}`,
  lineIndex: index,
  productId: '9',
  variantId: String(index + 1),
  quantity: 2,
  unitPriceMinor: '500',
  ...change,
});
const binding = (change: Partial<PurchaseBinding> = {}) =>
  ({ authorizationSetId: 'set', lines: [boundLine(0), boundLine(1)], ...change }) as PurchaseBinding;
const recorded = (change: Partial<RecordedPurchase> = {}): RecordedPurchase => ({
  installationGeneration: '2',
  currency: 'EUR',
  originalTotalMinor: '2000',
  isTest: false,
  authorizationSetIds: ['set'],
  lines: [boundLine(0), boundLine(1)],
  ...change,
});
const PAID = '2026-10-13T10:00:30.000Z';
const observed = (change: Partial<PurchaseObservation> = {}): PurchaseObservation => ({
  order: order(),
  bindings: [binding()],
  exception: null,
  firstPaidAt: PAID,
  ...change,
});

describe('isOrdinaryOrder', () => {
  it.each([
    ['no markers and no binding', [line('1', { attributes: [] })], [], true],
    ['other line properties', [line('1', { attributes: [{ key: 'gift_note', value: '_insignia_' }] })], [], true],
    [
      // Text for people: without a carrier it says nothing, whoever wrote it.
      'only a readable label',
      [line('1', { attributes: [{ key: '_customized_label', value: 'Customized: Front' }] })],
      [],
      true,
    ],
    ['no lines', [], [], true],
    ['a marker on one line', [line('1', { attributes: [] }), line('2')], [], false],
    ['a binding', [line('1', { attributes: [] })], [binding()], false],
  ])('%s', (_label, lines, bindings, expected) => {
    expect(isOrdinaryOrder({ order: order({ lines }), bindings })).toBe(expected);
  });
});

describe('purchaseInstallation', () => {
  const none = { recorded: null, bound: null, active: null, reading: '4', preInstall: false };
  it.each([
    ['the recorded purchase first', { recorded: '1', bound: '2', active: '3' }, '1', false],
    ['then the bound quote', { bound: '2', active: '3' }, '2', false],
    ['then the installation active at creation', { active: '3' }, '3', false],
    ['a between-installations order is unverified', {}, '4', true],
    ['a recorded pre-install order keeps reconciling', { recorded: '1', preInstall: true }, '1', false],
    ['a held quote binds whatever the creation time', { bound: '2', preInstall: true }, '2', false],
  ])('%s', (_label, facts, generation, originUnverified) => {
    expect(purchaseInstallation({ ...none, ...facts })).toEqual({ generation, originUnverified });
  });
  it('never records an unbound order from before the first installation', () => {
    expect(purchaseInstallation({ ...none, preInstall: true })).toBeNull();
  });
});

describe('orderCarriesBinding', () => {
  it.each([
    ['the same merchandise', {}, true],
    ['another product', { productId: 'gid://shopify/Product/8' }, false],
    ['no product', { productId: null }, false],
    ['another variant', { variantId: '3' }, false],
    ['another quantity', { quantity: 1 }, false],
    ['another price', { originalUnitPriceMinor: '499' }, false],
    ['a selling plan', { sellingPlanId: 'gid://shopify/SellingPlan/1' }, false],
    ['another line', { lineId: 'gid://shopify/LineItem/7' }, false],
  ])('%s', (_label, change, expected) => {
    expect(orderCarriesBinding(order({ lines: [line('1'), line('2', change)] }), binding())).toBe(expected);
  });
});

describe('purchaseOutcome', () => {
  const EDIT = 'UNSUPPORTED_ORDER_EDIT';
  const REFUSED = 'CHECKOUT_ENFORCEMENT_UNVERIFIED';
  const unmarked = order({ lines: [line('1', { attributes: [] }), line('2', { attributes: [] })] });
  const changedLine = (change: Partial<OrderLine>) => ({ order: order({ lines: [line('1'), line('2', change)] }) });
  const outcome = (exception: string | null, firstPaidAt: string | null = null) => ({ exception, firstPaidAt });

  it.each<[string, Partial<PurchaseObservation>, ReturnType<typeof outcome>]>([
    ['bound and paid', {}, outcome(null, PAID)],
    ['bound, not paid', { firstPaidAt: null }, outcome(null)],
    ['not verified', { bindings: [], exception: 'REFUSED' }, outcome('REFUSED')],
    ['verified without a binding', { bindings: [] }, outcome(null)],
  ])('first observation: %s', (_label, change, expected) => {
    expect(purchaseOutcome(observed(change), null)).toEqual(expected);
  });

  it.each<[string, Partial<PurchaseObservation>, Partial<RecordedPurchase>, ReturnType<typeof outcome>]>([
    ['unchanged', {}, {}, outcome(null, PAID)],
    ['read again without a binding', { bindings: [] }, {}, outcome(null)],
    ['currency changed', {}, { currency: 'USD' }, outcome(EDIT)],
    ['total changed', {}, { originalTotalMinor: '1' }, outcome(EDIT)],
    ['test flag changed', {}, { isTest: true }, outcome(EDIT)],
    ['test flag never stored', {}, { isTest: null }, outcome(null, PAID)],
    ['an edit outranks refusals', { exception: 'REFUSED' }, { currency: 'USD' }, outcome(EDIT)],
    ['markers lost', { order: unmarked, bindings: [] }, {}, outcome('CUSTOMIZATION_MARKERS_MISSING')],
    [
      'markers lost outranks a changed total',
      { order: unmarked, bindings: [] },
      { originalTotalMinor: '1' },
      outcome('CUSTOMIZATION_MARKERS_MISSING'),
    ],
    ['a changed line outranks lost markers', { order: order({ lines: [] }), bindings: [] }, {}, outcome(EDIT)],
    ['line gone', { order: order({ lines: [line('1')] }) }, {}, outcome(EDIT)],
    ['variant changed', changedLine({ variantId: '3' }), {}, outcome(EDIT)],
    ['quantity changed', changedLine({ quantity: 1 }), {}, outcome(EDIT)],
    ['price changed', changedLine({ originalUnitPriceMinor: '1' }), {}, outcome(EDIT)],
    ['selling plan added', changedLine({ sellingPlanId: '1' }), {}, outcome(EDIT)],
    ['product is not compared', changedLine({ productId: null }), {}, outcome(null, PAID)],
    ['another authorization set', { bindings: [binding({ authorizationSetId: 'other' })] }, {}, outcome(EDIT)],
    ['more bindings than recorded', { bindings: [binding(), binding()] }, {}, outcome(EDIT)],
    ['a recorded line not bound', { bindings: [binding({ lines: [boundLine(0)] })] }, {}, outcome(EDIT)],
    [
      'bound at another index',
      { bindings: [binding({ lines: [boundLine(0), boundLine(1, { lineIndex: 2 })] })] },
      {},
      outcome(EDIT),
    ],
  ])('recorded purchase: %s', (_label, change, stored, expected) => {
    expect(purchaseOutcome(observed(change), recorded(stored))).toEqual(expected);
  });

  it.each<[string, Partial<PurchaseObservation>, Partial<RecordedPurchase>, ReturnType<typeof outcome>]>([
    ['keeps an earlier installation’s binding and its payment', {}, {}, outcome(null, PAID)],
    ['still reports an edit', changedLine({ quantity: 1 }), {}, outcome(EDIT)],
    ['still reports lost markers', { order: unmarked }, {}, outcome('CUSTOMIZATION_MARKERS_MISSING')],
    ['keeps no other refusal', { exception: 'CHECKOUT_ORIGIN_UNVERIFIED' }, {}, outcome('CHECKOUT_ORIGIN_UNVERIFIED')],
    ['keeps nothing for the installation that bound it', {}, { installationGeneration: '2' }, outcome(REFUSED)],
    ['keeps nothing for a purchase never bound', {}, { authorizationSetIds: [], lines: [] }, outcome(REFUSED)],
  ])('refused admission: %s', (_label, change, stored, expected) => {
    expect(
      purchaseOutcome(
        observed({ bindings: [], exception: REFUSED, ...change }),
        recorded({ installationGeneration: '1', ...stored }),
      ),
    ).toEqual(expected);
  });

  const edited = (lines = [line('1'), line('2')], change: Partial<VerifiedOrder> = {}) =>
    order({ edited: true, lines, ...change });
  const recount = (index: number, quantity: number) => ({
    bindings: [binding({ lines: [boundLine(0), boundLine(1)].map((x, i) => (i === index ? { ...x, quantity } : x)) })],
  });
  it.each<[string, Partial<PurchaseObservation>, Partial<RecordedPurchase>, string]>([
    ['units removed', { order: edited([line('1', { currentQuantity: 1 }), line('2')]) }, {}, 'ORDER_EDITED'],
    [
      'units added to a line',
      { order: edited([line('1', { quantity: 3, currentQuantity: 3 }), line('2')]), ...recount(0, 3) },
      {},
      'ORDER_EDITED',
    ],
    ['a removed design', { order: edited([line('1'), line('2', { currentQuantity: 0 })]) }, {}, 'ORDER_EDITED'],
    [
      'a plain item added',
      { order: edited([line('1'), line('2'), line('3', { attributes: [] })]) },
      {},
      'ORDER_EDITED',
    ],
    ['a line gone', { order: edited([line('1')]) }, {}, EDIT],
    ['another variant', { order: edited([line('1'), line('2', { variantId: '3' })]) }, {}, EDIT],
    [
      'another product',
      { order: edited([line('1'), line('2')]), exception: 'ORDER_LINE_MISMATCH' },
      {},
      'ORDER_LINE_MISMATCH',
    ],
    ['the property lost on one line', { order: edited([line('1'), line('2', { attributes: [] })]) }, {}, EDIT],
    [
      'the property lost everywhere',
      { order: edited(unmarked.lines as OrderLine[]) },
      {},
      'CUSTOMIZATION_MARKERS_MISSING',
    ],
    ['units added on a line of their own', { order: edited([line('1'), line('2'), line('3')]) }, {}, EDIT],
    ['another price', { order: edited([line('1'), line('2', { originalUnitPriceMinor: '1' })]) }, {}, EDIT],
    ['another total at purchase', { order: edited() }, { originalTotalMinor: '1' }, EDIT],
    ['not verified', { order: edited(), bindings: [], exception: 'REFUSED' }, {}, 'REFUSED'],
    ['never matched to its design', { order: edited() }, { authorizationSetIds: [], lines: [] }, EDIT],
  ])('edited order: %s', (_label, change, stored, expected) => {
    expect(purchaseOutcome(observed({ firstPaidAt: null, ...change }), recorded(stored))).toEqual(outcome(expected));
  });
  it('an order edited before it was first read is never matched', () => {
    expect(purchaseOutcome(observed({ order: edited(), firstPaidAt: null }), null)).toEqual(outcome(EDIT));
  });
  it('an edited order of an earlier installation needs its property on every line', () => {
    const earlier = recorded({ installationGeneration: '1' });
    const refused = { bindings: [], exception: REFUSED, firstPaidAt: null };
    expect(purchaseOutcome(observed({ ...refused, order: edited() }), earlier)).toEqual(outcome('ORDER_EDITED'));
    const lost = edited([line('1'), line('2', { attributes: [] })]);
    expect(purchaseOutcome(observed({ ...refused, order: lost }), earlier)).toEqual(outcome(EDIT));
  });
  it('counts the recorded lines of an edited order as Shopify does now', () => {
    const changed = edited([line('1', { quantity: 10, currentQuantity: 6 }), line('2'), line('3', { attributes: [] })]);
    expect(currentQuantities(changed, recorded().lines)).toEqual({
      'gid://shopify/LineItem/1': 6,
      'gid://shopify/LineItem/2': 2,
    });
  });

  it('re-reads a split signed line idempotently, part by part', () => {
    // A discount split signed line 0 into order lines 1 (quantity 2) and 3 (quantity 1, the free part).
    const split = order({
      lines: [line('1'), line('2'), line('3', { variantId: 'gid://shopify/ProductVariant/1', quantity: 1 })],
    });
    const parts = [boundLine(0), boundLine(1), boundLine(0, { orderLineId: 'gid://shopify/LineItem/3', quantity: 1 })];
    expect(orderCarriesBinding(split, binding({ lines: parts }))).toBe(true);
    const stored = recorded({ lines: parts });
    expect(purchaseOutcome(observed({ order: split, bindings: [binding({ lines: parts })] }), stored)).toEqual(
      outcome(null, PAID),
    );
    expect(purchaseOutcome(observed({ order: split, bindings: [] }), stored)).toEqual(outcome(null));
    const swapped = order({
      lines: [line('1', { quantity: 1 }), line('2'), line('3', { variantId: 'gid://shopify/ProductVariant/1' })],
    });
    expect(purchaseOutcome(observed({ order: swapped, bindings: [] }), stored)).toEqual(outcome(EDIT));
    expect(purchaseOutcome(observed({ order: order(), bindings: [] }), stored)).toEqual(outcome(EDIT));
  });

  it('compares a purchase recorded without a binding by its order facts only', () => {
    const unbound = recorded({ authorizationSetIds: [], lines: [] });
    expect(purchaseOutcome(observed({ order: unmarked, bindings: [] }), unbound)).toEqual(outcome(null));
    expect(purchaseOutcome(observed(), unbound)).toEqual(outcome(null, PAID));
    expect(purchaseOutcome(observed(), { ...unbound, currency: 'USD' })).toEqual(outcome(EDIT));
  });
});
