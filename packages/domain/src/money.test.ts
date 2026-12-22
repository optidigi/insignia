import { describe, expect, it } from 'vitest';
import { formatMinor, parseMinor, parsePositiveDecimalRational, parseShopifyMinor, roundHalfUp } from './money.js';
import { convertMinor } from './pricing/evaluate.js';

describe('exact nonnegative money', () => {
  it('keeps exact cent and zero-exponent values', () => {
    expect(parseMinor('91.00', 2)).toBe(9100n);
    expect(formatMinor(9100n, 2)).toBe('91.00');
    expect(parseMinor('8', 0)).toBe(8n);
  });

  it('reads Shopify amounts, which carry zeros the currency does not have, without accepting a real fraction', () => {
    expect(parseShopifyMinor('1500.0', 0)).toBe(1500n);
    expect(parseShopifyMinor('1500', 0)).toBe(1500n);
    expect(parseShopifyMinor('10.0', 2)).toBe(1000n);
    expect(parseShopifyMinor('1.5', 3)).toBe(1500n);
    expect(parseShopifyMinor('1.5000', 3)).toBe(1500n);
    expect(parseShopifyMinor('0.0', 0)).toBe(0n);
    for (const [text, exponent] of [
      ['1500.5', 0],
      ['1.001', 2],
      ['1.', 2],
      ['01.0', 2],
      ['-1.0', 2],
      ['', 0],
    ] as const)
      expect(() => parseShopifyMinor(text, exponent)).toThrow();
  });

  it('rejects fractions, signs and overflow rather than rounding', () => {
    expect(() => parseMinor('1.001', 2)).toThrow();
    expect(() => parseMinor('1.000', 2)).toThrow();
    expect(() => parseMinor('-1.00', 2)).toThrow();
    expect(() => parseMinor('18446744073709551616', 0)).toThrow();
    expect(() => parseMinor('9'.repeat(10_000), 0)).toThrow();
    expect(() => parsePositiveDecimalRational(`1.${'0'.repeat(10_000)}`)).toThrow();
  });
});

describe('conversion', () => {
  it('rounds once, half away from zero', () => {
    for (const [numerator, denominator, rounded] of [
      [0n, 2n, 0n],
      [1n, 2n, 1n],
      [3n, 2n, 2n],
      [5n, 2n, 3n],
      [49n, 100n, 0n],
      [149n, 100n, 1n],
      [-1n, 2n, -1n],
      [-49n, 100n, 0n],
    ] as const)
      expect(roundHalfUp(numerator, denominator)).toBe(rounded);
  });

  it.each([
    // amount, from exponent, rate, fee, to exponent, converted
    ['5.00', 2, '0.837687', '1.02', 2, '4.27'],
    ['5.00', 2, '173.094', '1.02', 0, '883'],
    ['5.00', 2, '0.36', '1.015', 3, '1.827'],
    ['500', 0, '0.005777', '1', 2, '2.89'],
    ['500', 0, '0.002', '1.02', 3, '1.020'],
    ['1500', 0, '9.1', '1', 0, '13650'],
    ['1.250', 3, '2.7', '1', 2, '3.38'],
    ['1.250', 3, '480.5', '1', 0, '601'],
    ['0.00', 2, '173.094', '1.02', 0, '0'],
    // Exactly half goes up, a hair below stays down.
    ['0.01', 2, '0.5', '1', 2, '0.01'],
    ['0.01', 2, '0.499999999999999999', '1', 2, '0.00'],
    ['1.00', 2, '0.125', '1', 2, '0.13'],
    ['1.00', 2, '0.135', '1', 2, '0.14'],
    ['0.01', 2, '50', '1', 0, '1'],
    // Rate and fee are multiplied before the one rounding: 0.4951 rounded first would give 0.50 × 1.02 = 0.51.
    ['1.00', 2, '0.4951', '1.0099', 2, '0.50'],
  ])('%s (%i decimals) × %s × %s in %i decimals is %s', (amount, from, rateDecimal, feeDecimal, to, converted) => {
    expect(formatMinor(convertMinor(parseMinor(amount, from), { rateDecimal, feeDecimal }, from, to), to)).toBe(
      converted,
    );
  });
});
