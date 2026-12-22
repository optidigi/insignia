import { describe, expect, it } from 'vitest';
import { formatMinor, parseMinor, parsePositiveDecimalRational, parseShopifyMinor } from './money.js';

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
