import { currencyExponent } from '@insignia/contracts';
import { formatMoney } from '@insignia/ui-localization/money';

export function priceFormatter(currency: string, locale: string): (minor: number | bigint) => string {
  const exponent = currencyExponent(currency);
  if (exponent === undefined) throw new Error('Unknown currency');
  return (minor) => formatMoney(minor, { currency, exponent, locale });
}
