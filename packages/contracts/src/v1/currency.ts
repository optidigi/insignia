import { z } from 'zod';

/** Shopify's decimals (github.com/Shopify/money at f7521441), not ISO 4217's or `Intl`'s, which differ. Replaced codes
 * stay; XXX, CFP and USDC are left out. The Functions' `currency_exponent` is tested equal. */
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

export function currencyExponent(code: string): number | undefined {
  return CURRENCY_EXPONENTS.get(code);
}

export const CurrencyCodeSchema = z.string().refine((code) => CURRENCY_EXPONENTS.has(code), 'Unknown currency');

/** 999,999,999.99 with two decimals. Totals pass the safe integers, so add them up as bigint; the largest cart fits a u64. */
export const MAX_PRICE_MINOR = 99_999_999_999n;

/** Never rounds. "1,500" with three decimals is refused, as it can also mean 1500; stored text always has ".". */
export function parsePriceMinor(text: string, currency: string): bigint | null {
  const exponent = currencyExponent(currency);
  const match = /^(0|[1-9][0-9]{0,10})(?:(?:[.,]([0-9]{1,2}))|\.([0-9]{3}))?$/.exec(text.trim());
  const fraction = match?.[2] ?? match?.[3] ?? '';
  if (exponent === undefined || !match?.[1] || fraction.length > exponent) return null;
  const minor = BigInt(match[1] + fraction.padEnd(exponent, '0'));
  return minor <= MAX_PRICE_MINOR ? minor : null;
}

export function priceText(minor: bigint, exponent: number): string {
  if (!exponent) return String(minor);
  const digits = String(minor).padStart(exponent + 1, '0');
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}
