import { currencyExponent } from '@insignia/contracts';

/** Shopify's app proxy turns every app 5xx into a bare 500, so what a buyer can act on is a 4xx. */
export type BuyerRejectionCode =
  | 'REVIEW_REQUIRED'
  | 'UNSUPPORTED_MARKET'
  | 'ARTWORK_EXPIRED'
  | 'POSITION_INVALID'
  | 'PRODUCT_UNAVAILABLE'
  | 'COUNTRY_REQUIRED'
  | 'ENTITLEMENT_DENIED'
  | 'CAPACITY_EXCEEDED'
  /** Only an exhausted lifetime quota of the buyer session. */
  | 'RATE_LIMITED';

/** Public `details.reason`, never the rejected data. NOT_IN_PLAN is sent only when certain: without it the
 * storefront keeps its button. */
export type BuyerRejectionReason = 'NOT_OWNED' | 'NOT_OWNED_EXPIRED' | 'CART_LINES' | 'SESSION_QUOTA' | 'NOT_IN_PLAN';

/** For the operator log only, never the response. */
export type MarketRefusalReason =
  'STOREFRONT_MARKET_UNAVAILABLE' | 'COUNTRY_UNRECOGNISED' | 'CURRENCY_UNSUPPORTED' | 'CURRENCY_RATE_UNAVAILABLE';
/** Shop configuration only, never the buyer's country, IP or cart. */
export type MarketRefusal = { reason: MarketRefusalReason; storefrontMarketId?: string };

export class BuyerRejectedError extends Error {
  /** `detail` is for tests and debugging only; it never reaches a response or log. `market` reaches the log only. */
  constructor(
    readonly code: BuyerRejectionCode,
    detail: string = code,
    readonly reason?: BuyerRejectionReason,
    readonly market?: MarketRefusal,
  ) {
    super(detail);
    this.name = 'BuyerRejectedError';
  }
}

export function refuseMarket(reason: MarketRefusalReason, storefrontMarketId?: string): BuyerRejectedError {
  return new BuyerRejectedError('UNSUPPORTED_MARKET', `unsupported currency: ${reason}`, undefined, {
    reason,
    ...(storefrontMarketId ? { storefrontMarketId } : {}),
  });
}

export function assertSupportedCurrency(input: { shopCurrency: string; presentment: string; marketId?: string }): void {
  if (currencyExponent(input.shopCurrency) === undefined || currencyExponent(input.presentment) === undefined)
    throw refuseMarket('CURRENCY_UNSUPPORTED', input.marketId);
}

/** Thrown before anything is stored; a plain retry prepares for the new day. */
export class ShopDayChangedError extends Error {
  constructor() {
    super('shop-local day changed before signing');
    this.name = 'ShopDayChangedError';
  }
}
