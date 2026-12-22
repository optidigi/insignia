import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCustomized, LINE } from '../src/cart-line.ts';
import { type CartJsLine, cartReviewReason, customizedLineNeedsReview, signedLine } from '../src/cart-review.ts';
import { checkoutOutlook } from '../src/designer/checkout-outlook.ts';
import { lineCarriers } from './support.mts';

const TODAY = 20800;
const records = [
  { variantId: '101', unitMinor: '1745' },
  { variantId: '102', unitMinor: '2000' },
];
/** The cart lines of one accepted set, priced as signed. */
const signedSet = (context: Parameters<typeof lineCarriers>[1] = {}): CartJsLine[] =>
  lineCarriers(records, { validThroughDay: TODAY + 1, ...context }).carriers.map((carrier, index) => ({
    variant_id: Number(records[index]?.variantId),
    quantity: 1,
    original_price: Number(records[index]?.unitMinor),
    properties: { [LINE]: carrier },
  }));
const here = { currency: 'EUR', country: 'DE', marketId: 'gid://shopify/Market/42' };
const [first, second] = signedSet() as [CartJsLine, CartJsLine];
const based = signedSet({ signsBase: true });
const lost = (lines: CartJsLine[]) => lines.map((line) => ({ ...line, original_price: 900 }));
const carrier = String(first.properties?.[LINE]);
/** The line with one carrier byte replaced. */
const withByte = (index: number, value: number): CartJsLine => {
  const bytes = Buffer.from(carrier, 'base64url');
  bytes[index] = value;
  return { ...first, properties: { [LINE]: bytes.toString('base64url') } };
};

const reasons: [string, CartJsLine[], Parameters<typeof cartReviewReason>[1], ReturnType<typeof cartReviewReason>][] = [
  ['an empty cart', [], here, undefined],
  ['a set at its signed prices', [first, second], here, undefined],
  ['a removed line and a changed quantity', [{ ...second, quantity: 9 }], here, undefined],
  // Checkout refuses another currency at any price, and another country unless the set signs its base prices.
  ['another currency at the signed prices', based, { ...here, currency: 'USD' }, 'context'],
  ['another country at the signed prices', [first, second], { ...here, country: 'FR' }, 'context'],
  ['another Market at the signed prices', [first, second], { ...here, marketId: '43' }, 'context'],
  ['another country and Market at signed base prices', based, { ...here, country: 'FR', marketId: '43' }, undefined],
  ['a price lost to another country with signed base prices', lost(based), { ...here, country: 'FR' }, 'context'],
  ['a price lost at home with signed base prices', lost(based), here, 'changed'],
  [
    'a lapsed set with signed base prices in another country',
    lost(signedSet({ signsBase: true, validThroughDay: TODAY })),
    { ...here, country: 'FR' },
    'expired',
  ],
  ['signed prices on the last day', signedSet({ validThroughDay: TODAY }), here, undefined],
  [
    'signed prices a day later, still the last day in some zone',
    signedSet({ validThroughDay: TODAY - 1 }),
    here,
    undefined,
  ],
  ['signed prices after the last day in every zone', signedSet({ validThroughDay: TODAY - 2 }), here, 'expired'],
  ['a lost price', [{ ...first, original_price: 900 }, second], here, 'changed'],
  ['a missing price', [{ ...first, original_price: undefined }], here, 'changed'],
  ['lines of two sets at their signed prices', [first, ...signedSet({ set: 2 })], here, 'changed'],
  ['an undecodable line', [{ ...first, properties: { [LINE]: 'carrier' } }], here, 'changed'],
  ['a legacy line', [{ ...first, properties: { _insignia_member_v2: 'm' } }], here, 'changed'],
  ['a lost price in another currency', [{ ...first, original_price: 900 }], { ...here, currency: 'USD' }, 'context'],
  ['a lost price in another country', [{ ...first, original_price: 900 }], { ...here, country: 'FR' }, 'context'],
  ['a lost price in another Market', [{ ...first, original_price: 900 }], { ...here, marketId: '43' }, 'context'],
  ['a lost price in an unknown context', [{ ...first, original_price: 900 }], {}, 'changed'],
  ['a lost price on the last day', lost(signedSet({ validThroughDay: TODAY })), here, 'expired'],
  [
    'a lost price on the last day, in another currency',
    lost(signedSet({ validThroughDay: TODAY })),
    { ...here, currency: 'USD' },
    'context',
  ],
  [
    'two lapsed sets',
    [...signedSet({ validThroughDay: TODAY }), ...signedSet({ set: 2, validThroughDay: TODAY })],
    here,
    'changed',
  ],
];
for (const [name, lines, context, expected] of reasons)
  test(`the review reason for ${name} is ${expected ?? 'none'}`, () => {
    assert.equal(cartReviewReason(lines, context, TODAY), expected);
  });

test('a set belongs to the company location it was signed for, or to buyers without one', () => {
  const company = (validThroughDay = TODAY + 1) => signedSet({ companyLocationId: '77', validThroughDay });
  const at = (companyLocationId: string) => ({ ...here, companyLocationId });
  assert.equal(cartReviewReason(company(), at('77'), TODAY), undefined);
  assert.equal(cartReviewReason(lost(company(TODAY)), at('77'), TODAY), 'expired');
  // Even at its signed prices, and never `expired`: renewal keeps the set's buyer.
  assert.equal(cartReviewReason(company(), at('78'), TODAY), 'changed');
  assert.equal(cartReviewReason(company(TODAY), here, TODAY), 'changed');
  assert.equal(cartReviewReason([first], at('77'), TODAY), 'changed');
  assert.equal(cartReviewReason(lost(signedSet({ validThroughDay: TODAY })), at('77'), TODAY), 'changed');
});

test('only a customized line whose signed price is not shown needs review', () => {
  assert.equal(customizedLineNeedsReview(first), false);
  assert.equal(customizedLineNeedsReview({ ...first, original_price: 1744 }), true);
  assert.equal(customizedLineNeedsReview({ original_price: 1, properties: { Gift: 'Yes' } }), false);
  assert.equal(customizedLineNeedsReview({ original_price: 1 }), false);
  for (const [field, index, value] of [
    ['magic', 0, 0],
    ['version', 4, 2],
    ['unknown flags', 5, 2],
    ['a base price that is not there', 5, 1],
    ['no lines', 60, 0],
    ['too many lines', 60, 33],
    ['another proof depth', 61, 2],
    ['a line outside its set', 177, 2],
  ] as const)
    assert.equal(customizedLineNeedsReview(withByte(index, value)), true, field);
});

test('cart.js amounts are hundredths in every currency, so signed prices compare without a false change', () => {
  const shown = (unitMinor: string, currency: string, exponent: number, original_price: number) =>
    customizedLineNeedsReview({
      original_price,
      properties: { [LINE]: lineCarriers([{ variantId: '101', unitMinor }], { currency, exponent }).carriers[0] },
    });
  assert.equal(shown('1500', 'JPY', 0, 150000), false);
  assert.equal(shown('1500', 'JPY', 0, 1500), true);
  assert.equal(shown('1500', 'JPY', 0, 149900), true);
  assert.equal(shown('1500', 'KWD', 3, 150), false);
  // A third decimal doesn't fit in hundredths, whichever way Shopify rounds it.
  assert.equal(shown('1505', 'KWD', 3, 150), false);
  assert.equal(shown('1505', 'KWD', 3, 151), false);
  assert.equal(shown('1505', 'KWD', 3, 149), true);
  assert.equal(shown('1505', 'KWD', 3, 152), true);
  assert.equal(shown('1500', 'KWD', 3, 149), true);
  assert.equal(shown('1500', 'KWD', 3, 100), true);
});

test('every Insignia line property marks a line as customized, and nothing else does', () => {
  for (const key of ['_insignia_line_v3', '_insignia_quote_v2', '_insignia_member_v2'])
    assert.equal(isCustomized({ properties: { [key]: '' } }), true, key);
  for (const line of [{}, { properties: {} }, { properties: { _insignia: 'x' } }])
    assert.equal(isCustomized(line), false);
});

test('checkout is called certain only when every time zone and price agrees', () => {
  const outlook = (lines: CartJsLine[], currency = 'EUR', companyLocationId?: string) =>
    checkoutOutlook({ cartReviewReason, signedLine }, lines, { currency, companyLocationId }, TODAY);
  const based = (context: Parameters<typeof signedSet>[0] = {}) => signedSet({ signsBase: true, ...context });
  assert.equal(outlook(based()), 'accepted');
  assert.equal(outlook([first, second]), 'unknown', 'a set for one country only: this page may be older than the cart');
  assert.equal(outlook([]), 'unknown');
  assert.equal(outlook(based({ validThroughDay: TODAY })), 'unknown', 'the last day may be over in the shop');
  assert.equal(outlook(based({ validThroughDay: TODAY - 1 })), 'unknown', 'a zone behind UTC may still be in it');
  assert.equal(outlook(based({ validThroughDay: TODAY - 2 })), 'refused');
  assert.equal(outlook(based().map((line) => ({ ...line, original_price: 900 }))), 'unknown');
  assert.equal(outlook(based(), 'USD'), 'refused');
  assert.equal(outlook([first, second], 'USD'), 'refused');
  assert.equal(outlook(signedSet({ companyLocationId: '77' }), 'EUR', '77'), 'accepted');
  assert.equal(outlook(signedSet({ companyLocationId: '77' })), 'unknown');
});
