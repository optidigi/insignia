import { z } from 'zod';

/**
 * Every currency a Shopify store or Market can use, by its number of decimals. This is the only TypeScript table; the
 * Functions' copy (`currency_exponent` in crates/cart-authorization) is tested equal to it. An unknown code is refused.
 *
 * Codes: Shopify's `CurrencyCode` enum, API 2026-10, without `XXX` (no currency), `CFP` (not a code Shopify's own
 * money library knows; the CFP franc is `XPF`) and `USDC` (a signed cart line holds three letters).
 * Codes Shopify marks as replaced stay: a store may still use one.
 * Decimals: Shopify's money library, github.com/Shopify/money `config/currency_*.yml` (`subunit_to_unit`) at f7521441.
 * It differs from ISO 4217 for MGA and MRU, which have no decimals at Shopify and two in ISO. Browsers disagree with
 * Shopify for more of them (HUF, IDR, COP, PKR, …), so never take the decimals from `Intl`.
 */
const CODES = {
  0: 'BIF BYR CLP DJF GNF ISK JPY KMF KRW MGA MRU PYG RWF UGX VND VUV XAF XOF XPF',
  2:
    'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CNY ' +
    'COP CRC CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HRK HTG HUF IDR ILS ' +
    'INR IRR JEP JMD KES KGS KHR KID KYD KZT LAK LBP LKR LRD LSL LTL LVL MAD MDL MKD MMK MNT MOP MUR MVR MWK MXN ' +
    'MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLL SOS ' +
    'SRD SSP STD STN SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD UYU UZS VED VEF VES WST XCD XCG YER ZAR ZMW',
  3: 'BHD IQD JOD KWD LYD OMR TND',
} as const;

export const CURRENCY_MATRIX_VERSION = 'shopify-currency-exponents-v2';
export const CURRENCY_EXPONENTS: ReadonlyMap<string, number> = new Map(
  Object.entries(CODES).flatMap(([exponent, codes]) => codes.split(' ').map((code) => [code, Number(exponent)])),
);

/** The number of decimals Shopify uses for a currency; undefined for a code it does not offer. */
export function currencyExponent(code: string): number | undefined {
  return CURRENCY_EXPONENTS.get(code);
}

export const CurrencyCodeSchema = z.string().refine((code) => CURRENCY_EXPONENTS.has(code), 'Unknown currency');

/** The highest price a merchant can enter, in minor units: 999,999,999.99 with two decimals. Ten thousand items at
 * this price still add up exactly in a browser. */
export const MAX_PRICE_MINOR = 99_999_999_999n;

/**
 * A merchant's price as exact minor units, or null when it is not a price in this currency: more decimals than the
 * currency has, above the maximum, or not a plain number. Never rounded. "." and "," both separate decimals, but
 * "1,500" with three decimals is refused: it can also mean 1500, and stored text always has ".".
 */
export function parsePriceMinor(text: string, currency: string): bigint | null {
  const exponent = currencyExponent(currency);
  const match = /^(0|[1-9][0-9]{0,10})(?:(?:[.,]([0-9]{1,2}))|\.([0-9]{3}))?$/.exec(text.trim());
  const fraction = match?.[2] ?? match?.[3] ?? '';
  if (exponent === undefined || !match?.[1] || fraction.length > exponent) return null;
  const minor = BigInt(match[1] + fraction.padEnd(exponent, '0'));
  return minor <= MAX_PRICE_MINOR ? minor : null;
}

/** Exact minor units as dot-decimal text with all of the currency's decimals: 1500 is "15.00", "1500" or "1.500". */
export function priceText(minor: bigint, exponent: number): string {
  if (!exponent) return String(minor);
  const digits = String(minor).padStart(exponent + 1, '0');
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}
