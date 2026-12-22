import { currencyExponent, MAX_PRICE_MINOR, parsePriceMinor, priceText } from '@insignia/contracts';
import { formatMoney } from '@insignia/ui-localization/money';
import { parseDecimalText } from '../shared/decimal-input.mts';

export type PriceResult = { kind: 'valid'; minor: bigint } | { kind: 'invalid' };
/** Whether a price field holds a price. */
export type PriceCheck = (value: string) => boolean;

export function cellKey(locationId: string, sizeId: string): string {
  return JSON.stringify([locationId, sizeId]);
}

/** The store's currency always comes from the server, which knows the same list. */
function exponentOf(currency: string): number {
  const exponent = currencyExponent(currency);
  if (exponent === undefined) throw new Error('Unknown currency');
  return exponent;
}

export function parsePrice(value: string, currency: string): PriceResult {
  const minor = parsePriceMinor(value, currency);
  return minor === null ? { kind: 'invalid' } : { kind: 'valid', minor };
}

export const priceIn =
  (currency: string): PriceCheck =>
  (value) =>
    parsePriceMinor(value, currency) !== null;

/** For a draft whose currency isn't at hand; the server checks the amount against the currency on save. */
export const readablePrice: PriceCheck = (value) => parseDecimalText(value) !== null;

/** A valid price becomes exact text with all of the currency's decimals ("7,5" is "7.50" in euros); invalid text is
 * never turned into an amount. */
export function canonicalPriceText(value: string, currency: string): string {
  const price = parsePrice(value, currency);
  return price.kind === 'valid' ? priceText(price.minor, exponentOf(currency)) : value;
}

export function hasDecimals(currency: string): boolean {
  return exponentOf(currency) > 0;
}

/** The short sign before a price field; a currency without one shows its code. */
export function currencyPrefix(currency: string, locale: string): string {
  const parts = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
  return parts.formatToParts(0).find(({ type }) => type === 'currency')?.value ?? currency;
}

export function formatPrice(minor: bigint, locale: string, currency: string): string {
  return formatMoney(minor, { currency, exponent: exponentOf(currency), locale });
}

export function formattedMaximumPrice(locale: string, currency: string): string {
  return formatPrice(MAX_PRICE_MINOR, locale, currency);
}
