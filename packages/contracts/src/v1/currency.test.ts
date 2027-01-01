import { expect, it } from 'vitest';
import { BUYER_CART_CAPACITY } from './buyer-cart-capacity.js';
import {
  CURRENCY_EXPONENTS,
  CurrencyCodeSchema,
  currencyExponent,
  MAX_PRICE_MINOR,
  parsePriceMinor,
  priceText,
} from './currency.js';

it('lists every currency once, with the decimals Shopify uses', () => {
  expect(CURRENCY_EXPONENTS.size).toBe(161);
  for (const code of CURRENCY_EXPONENTS.keys()) expect(code).toMatch(/^[A-Z]{3}$/);
  expect(['USD', 'JPY', 'KWD', 'HUF', 'IDR', 'MGA', 'MRU'].map(currencyExponent)).toEqual([2, 0, 3, 2, 2, 0, 0]);
  for (const code of ['XXX', 'CFP', 'usd', '', 'constructor'])
    expect(CurrencyCodeSchema.safeParse(code).success).toBe(false);
});

it('reads and writes a price exactly in minor units', () => {
  for (const [text, currency, minor, written] of [
    ['15', 'EUR', 1500n, '15.00'],
    ['7,5', 'EUR', 750n, '7.50'],
    ['0.05', 'EUR', 5n, '0.05'],
    ['1500', 'JPY', 1500n, '1500'],
    ['0', 'JPY', 0n, '0'],
    ['1.5', 'KWD', 1500n, '1.500'],
    ['1.500', 'KWD', 1500n, '1.500'],
    ['1,5', 'KWD', 1500n, '1.500'],
    ['0.001', 'KWD', 1n, '0.001'],
    ['999999999.99', 'IDR', MAX_PRICE_MINOR, '999999999.99'],
  ] as const) {
    expect(parsePriceMinor(text, currency)).toBe(minor);
    expect(priceText(minor, currencyExponent(currency) ?? 0)).toBe(written);
  }
  const { variants, quantity } = BUYER_CART_CAPACITY;
  expect(MAX_PRICE_MINOR * BigInt(variants * quantity)).toBeLessThan(2n ** 64n);
});

it('refuses a price it would have to round or guess', () => {
  for (const [text, currency] of [
    ['1.5', 'JPY'],
    ['1500.0', 'JPY'],
    ['1.005', 'EUR'],
    ['1.0005', 'KWD'],
    ['1,500', 'KWD'],
    ['?1.500', 'KWD'],
    ['1.234,5', 'EUR'],
    ['1000000000', 'EUR'],
    ['-1', 'EUR'],
    ['', 'EUR'],
    ['01', 'EUR'],
    ['1', 'XXX'],
  ] as const)
    expect(parsePriceMinor(text, currency)).toBeNull();
});
