import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCustomized, LINE } from '../src/cart-line.ts';
import { type CartJsLine, cartReviewReason, customizedLineNeedsReview } from '../src/cart-review.ts';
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
  // Correct prices are never questioned, whatever the context or day says.
  ['another currency at the signed prices', [first, second], { ...here, currency: 'USD' }, undefined],
  ['a lapsed set at the signed prices', signedSet({ validThroughDay: TODAY - 5 }), here, undefined],
  ['a lost price', [{ ...first, original_price: 900 }, second], here, 'changed'],
  ['a missing price', [{ ...first, original_price: undefined }], here, 'changed'],
  ['lines of two sets at their signed prices', [first, ...signedSet({ set: 2 })], here, 'changed'],
  ['an undecodable line', [{ ...first, properties: { [LINE]: 'carrier' } }], here, 'changed'],
  ['a legacy line', [{ ...first, properties: { _insignia_member_v2: 'm' } }], here, 'changed'],
  ['a lost price in another currency', [{ ...first, original_price: 900 }], { ...here, currency: 'USD' }, 'context'],
  ['a lost price in another country', [{ ...first, original_price: 900 }], { ...here, country: 'FR' }, 'context'],
  ['a lost price in another Market', [{ ...first, original_price: 900 }], { ...here, marketId: '43' }, 'context'],
  ['a lost price in an unknown context', [{ ...first, original_price: 900 }], {}, 'changed'],
  [
    'a lost price on the last day',
    signedSet({ validThroughDay: TODAY }).map((line) => ({ ...line, original_price: 900 })),
    here,
    'expired',
  ],
  [
    'a lost price on the last day, in another currency',
    signedSet({ validThroughDay: TODAY }).map((line) => ({ ...line, original_price: 900 })),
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

test('every customized line of a company buyer needs review, even at its signed price', () => {
  assert.equal(cartReviewReason([first], { companyBuyer: true }), 'company');
  assert.equal(cartReviewReason([first], { country: 'XX', companyBuyer: true }), 'company');
  assert.equal(cartReviewReason([], { companyBuyer: true }), undefined);
});

test('only a customized line whose signed price is not shown needs review', () => {
  assert.equal(customizedLineNeedsReview(first), false);
  assert.equal(customizedLineNeedsReview({ ...first, original_price: 1744 }), true);
  assert.equal(customizedLineNeedsReview({ original_price: 1, properties: { Gift: 'Yes' } }), false);
  assert.equal(customizedLineNeedsReview({ original_price: 1 }), false);
  for (const [field, index, value] of [
    ['magic', 0, 0],
    ['version', 4, 2],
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
