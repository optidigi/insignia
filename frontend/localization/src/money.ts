export interface MoneyFormat {
  readonly currency: string;
  /** Always given: `Intl` has its own number of decimals for some currencies. */
  readonly exponent: number;
  readonly locale: string;
  readonly display?: 'symbol' | 'code';
}

/** Whole minor units go in exactly; nothing is rounded. */
export function formatMoney(minor: bigint | number | string, format: MoneyFormat): string {
  const { currency, exponent, locale, display = 'symbol' } = format;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    currencyDisplay: display,
    // Western digits, as Shopify's own prices.
    numberingSystem: 'latn',
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
    // Decimal text formats exactly, also above 2^53; the library types still name only numbers.
  }).format(`${BigInt(minor)}E-${exponent}` as unknown as number);
}
