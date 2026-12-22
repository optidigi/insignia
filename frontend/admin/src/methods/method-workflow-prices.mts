import { currencyExponent, MAX_PRICE_MINOR, parsePriceMinor, priceText } from '@insignia/contracts';
import { formatMoney } from '@insignia/ui-localization/money';
import { decimalSeparator, localizedDecimalText, parseDecimalText } from '../shared/decimal-input.mts';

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

/** Marks a refused entry, so that nothing after the field can read it as a price. */
const TWO_MEANINGS = '?';

/**
 * What a price field stores for typed text: `canonicalPriceText`, except in a currency with three decimals. There
 * "1,500" is 1500 to one reader and 1.500 to another, so three digits count as decimals only after the separator of the
 * app's own number format. After the other one the text is stored with a mark, because "1.500" typed in German would
 * otherwise be the stored form of 1,500.
 */
export function typedPriceText(typed: string, currency: string, formatLocale: string): string {
  const separator = exponentOf(currency) === 3 ? /^[0-9]+([.,])[0-9]{3}$/.exec(typed.trim())?.[1] : undefined;
  if (!separator) return canonicalPriceText(typed, currency);
  if (separator !== decimalSeparator(formatLocale, currency)) return `${TWO_MEANINGS}${typed.trim()}`;
  const text = typed.replace(separator, '.');
  return parsePrice(text, currency).kind === 'valid' ? canonicalPriceText(text, currency) : typed;
}

export type PriceProblem =
  | { kind: 'range'; formattedMaximum: string; decimals: number }
  | { kind: 'whole-range'; formattedMaximum: string }
  | { kind: 'two-meanings'; enteredPrice: string; formattedWhole: string; formattedDecimal: string };

/** Why the stored text is no price; null when it is one. The amounts are written as the field takes them. */
export function priceProblem(value: string, currency: string, formatLocale: string): PriceProblem | null {
  if (parsePrice(value, currency).kind === 'valid') return null;
  if (value.startsWith(TWO_MEANINGS)) {
    const enteredPrice = value.slice(TWO_MEANINGS.length);
    const digits = enteredPrice.replace(/[.,]/, '');
    return {
      kind: 'two-meanings',
      enteredPrice,
      formattedWhole: digits.replace(/^0+(?=.)/, ''),
      formattedDecimal: enteredPrice.replace(/[.,]/, decimalSeparator(formatLocale, currency)),
    };
  }
  const decimals = exponentOf(currency);
  const formattedMaximum = localizedDecimalText(priceText(MAX_PRICE_MINOR, decimals), formatLocale, currency);
  return decimals > 0 ? { kind: 'range', formattedMaximum, decimals } : { kind: 'whole-range', formattedMaximum };
}

/** What a price field shows for stored text: a price with the app's separator, anything else exactly as typed. */
export function shownPriceText(value: string, currency: string, formatLocale: string): string {
  if (value.startsWith(TWO_MEANINGS)) return value.slice(TWO_MEANINGS.length);
  return parsePrice(value, currency).kind === 'invalid' ? value : localizedDecimalText(value, formatLocale, currency);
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
