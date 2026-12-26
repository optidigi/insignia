import { FX_RESOLUTION_VERSION, type FxResolution } from '@insignia/domain';
import { refuseMarket } from '../quote/buyer-errors.js';
import { CatalogContextUnavailable, type CurrencyConversion } from './catalog-context.js';

/** A third-currency price list shows a rate from that currency, which says nothing about the store's. */
function agreed(
  conversions: readonly (CurrencyConversion | undefined)[],
  target: { shopCurrency: string; presentment: string },
): CurrencyConversion | null {
  const [first, ...others] = conversions.filter(
    (entry) => entry?.fromCurrency === target.shopCurrency && entry.toCurrency === target.presentment,
  );
  if (others.some((entry) => entry?.rateDecimal !== first?.rateDecimal || entry?.feeDecimal !== first?.feeDecimal))
    throw new CatalogContextUnavailable('rate_conflict');
  return first ?? null;
}

/** A store has one rate per currency, so different rates mean it changed during the read: choose none and
 * fail as retryable. Never take a rate from another source. */
export async function surchargeConversion(
  target: { shopCurrency: string; presentment: string; marketId?: string },
  own: readonly (CurrencyConversion | undefined)[],
  readStore: () => Promise<readonly CurrencyConversion[]>,
): Promise<FxResolution | null> {
  if (target.presentment === target.shopCurrency) return null;
  const product = agreed(own, target);
  const conversion = product ?? agreed(await readStore(), target);
  if (!conversion) throw refuseMarket('CURRENCY_RATE_UNAVAILABLE', target.marketId);
  return { version: FX_RESOLUTION_VERSION, ...conversion, source: product ? 'PRODUCT' : 'STORE' };
}
