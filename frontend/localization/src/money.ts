export interface MoneyFormat {
  readonly currency: string;
  /** The currency's number of decimals at Shopify. Always given: `Intl` has its own number for some currencies. */
  readonly exponent: number;
  readonly locale: string;
  /** "code" writes "USD 15.00", for merchants whose orders can be in several dollar currencies. */
  readonly display?: 'symbol' | 'code';
}

/** The one money formatter of Designer, storefront and admin. Whole minor units go in, exactly; nothing is rounded. */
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
    // Decimal text is formatted exactly, also above 2^53. The library types here still name only numbers.
  }).format(`${BigInt(minor)}E-${exponent}` as unknown as number);
}
