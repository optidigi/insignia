import { expect, it } from 'vitest';
import { formatMoney } from './money.js';

const plain = (value: string) => value.replace(/[\u00a0\u202f]/g, ' ');
const money = (minor: bigint | number | string, currency: string, exponent: number, locale: string) =>
  plain(formatMoney(minor, { currency, exponent, locale }));

it('writes each currency with its own decimals in the given language', () => {
  expect(money(1500, 'EUR', 2, 'en')).toBe('€15.00');
  expect(money(1500, 'EUR', 2, 'nl')).toBe('€ 15,00');
  expect(money(1500, 'EUR', 2, 'pl')).toBe('15,00 €');
  expect(money(1500, 'JPY', 0, 'en')).toBe('¥1,500');
  expect(money(1500, 'KWD', 3, 'en')).toBe('KWD 1.500');
  expect(money(1, 'KWD', 3, 'de')).toBe('0,001 KWD');
});

it("uses Shopify's decimals where the browser's own differ", () => {
  expect(money(1_500_000, 'IDR', 2, 'id')).toBe('Rp 15.000,00');
  expect(money(1500, 'HUF', 2, 'en')).toBe('HUF 15.00');
  expect(money(1500, 'MGA', 0, 'en')).toBe('MGA 1,500');
});

it('keeps every digit of large amounts, the sign of small ones and Western digits', () => {
  expect(money('900719925474099199', 'EUR', 2, 'en-US')).toBe('€9,007,199,254,740,991.99');
  expect(money(-25n, 'EUR', 2, 'en-US')).toBe('-€0.25');
  expect(money(1500, 'EGP', 2, 'ar-EG')).toMatch(/15\.00/);
  expect(plain(formatMoney(1500, { currency: 'USD', exponent: 2, locale: 'en', display: 'code' }))).toBe('USD 15.00');
  expect(() => formatMoney('1.5', { currency: 'USD', exponent: 2, locale: 'en' })).toThrow();
});
