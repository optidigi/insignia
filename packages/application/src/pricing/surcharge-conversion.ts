import { FX_RESOLUTION_VERSION, type FxResolution } from '@insignia/domain';
import { refuseMarket } from '../quote/buyer-errors.js';
import { CatalogContextUnavailable, type CurrencyConversion } from './catalog-context.js';

/** The one conversion from the store's to the shopper's currency these prices show, or null when none does. A price
 * list in a third currency shows a rate from that currency, which says nothing about the store's. */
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

/**
 * How the merchant's surcharges, entered in the store's currency, become the shopper's: exactly as Shopify converts
 * product prices, its fee included. Null when both currencies are the same.
 *
 * The rate comes from the prices already read for the product. When a fixed price hides it there, one extra read
 * looks at other products of the store. A store has one rate per currency, so different rates mean it changed
 * during the read: nothing is chosen and the request fails as retryable. Without a rate the shopper is refused; no
 * other source is ever used.
 */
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
