import { currencyExponent, MAX_PRICE_MINOR, parsePriceMinor, priceText } from '@insignia/contracts';
import { formatMoney } from '@insignia/ui-localization/money';
import { decimalSeparator, localizedDecimalText, parseDecimalText } from '../shared/decimal-input.mts';

export type PriceResult = { kind: 'valid'; minor: bigint } | { kind: 'invalid' };
export type PriceCheck = (value: string) => boolean;

export function cellKey(locationId: string, sizeId: string): string {
  return JSON.stringify([locationId, sizeId]);
}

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

/** The server checks the amount against the currency on save. */
export const readablePrice: PriceCheck = (value) => parseDecimalText(value) !== null;

export function canonicalPriceText(value: string, currency: string): string {
  const price = parsePrice(value, currency);
  return price.kind === 'valid' ? priceText(price.minor, exponentOf(currency)) : value;
}

/** Marks a refused entry, so that nothing after the field can read it as a price. */
const TWO_MEANINGS = '?';

/** With three decimals "1,500" is ambiguous: three digits are decimals only after the app's own separator. After the
 * other one the text is marked, or it would read as a stored 1.500. */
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

export function shownPriceText(value: string, currency: string, formatLocale: string): string {
  if (value.startsWith(TWO_MEANINGS)) return value.slice(TWO_MEANINGS.length);
  return parsePrice(value, currency).kind === 'invalid' ? value : localizedDecimalText(value, formatLocale, currency);
}

export function hasDecimals(currency: string): boolean {
  return exponentOf(currency) > 0;
}

export function currencyPrefix(currency: string, locale: string): string {
  const parts = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
  return parts.formatToParts(0).find(({ type }) => type === 'currency')?.value ?? currency;
}

export function formatPrice(minor: bigint, locale: string, currency: string): string {
  return formatMoney(minor, { currency, exponent: exponentOf(currency), locale });
}
