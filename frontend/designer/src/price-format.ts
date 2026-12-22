import { currencyExponent } from '@insignia/contracts';
import { formatMoney } from '@insignia/ui-localization/money';

/** Formats a configured price, in minor units of the store's currency. */
export function priceFormatter(currency: string, locale: string): (minor: number) => string {
  const exponent = currencyExponent(currency);
  if (exponent === undefined) throw new Error('Unknown currency');
  return (minor) => formatMoney(minor, { currency, exponent, locale });
}
