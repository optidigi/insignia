import type { AcceptedQuote, QuoteAuthorizationSet, QuoteContext, QuoteIssuanceWindow } from '../quote/accept-quote.js';
import type { AcceptedShopifyApiVersion } from '../shopify/api-version.js';

/** Supplied only by an independently authenticated, fully paginated provider read. */
export type VerifiedOrder = {
  shopId: string;
  installationGeneration: string;
  orderId: string;
  /** Optional verified provider display label; never customer identity. */
  orderName?: string | null;
  createdAt: string;
  updatedAt: string;
  observedAt: string;
  currency: string;
  country: string | null;
  marketId: string | null;
  contextVerified: boolean;
  /** Provider-owned origin and correlation, not a validation execution receipt. */
  checkoutOrigin?: {
    creatorAppId: string | null;
    sourceName: string | null;
    checkoutTokenDigest: string | null;
  };
  totalPriceMinor: string;
  test: boolean;
  edited: boolean;
  /** The Admin API version the order was read at; an earlier accepted version stays valid (spec §6.10). */
  sourceApiVersion: AcceptedShopifyApiVersion;
  complete: boolean;
  financialStatus: string;
  cancelledAt: string | null;
  lines: readonly {
    lineId: string;
    productId: string | null;
    variantId: string | null;
    quantity: number;
    currentQuantity: number;
    originalUnitPriceMinor: string;
    sellingPlanId: string | null;
    attributes: readonly { key: string; value: string }[];
  }[];
  transactions: readonly {
    transactionId: string;
    kind: string;
    status: string;
    occurredAt: string | null;
    amountMinor: string;
    currency: string;
  }[];
  refunds: readonly {
    refundId: string;
    occurredAt: string;
    currency: string;
    amountMinor: string;
    lines: readonly { lineId: string; quantity: number; amountMinor: string }[];
  }[];
};

export type HistoricalPurchaseOffer = {
  quote: AcceptedQuote;
  authorization: QuoteAuthorizationSet;
  issuance: QuoteIssuanceWindow;
  /** The country and Market a renewal signed this set for; absent for the set issued at acceptance (the quote's). */
  context?: QuoteContext;
  publicKey: Uint8Array;
  keyRevokedAt: string | null;
  installationWindow: { generation: string; startedAt: string; deactivatedAt: string | null };
  /** Historical payload with original collection deadlines, never reconstructed from current config. */
  designPayload: unknown;
  payloadCollectedAt: string;
  payloadExpiresAt: string;
};
export type PurchaseBinding = {
  quoteId: string;
  authorizationSetId: string;
  quote: AcceptedQuote;
  /** The country and Market of the ordered set; absent when they are the quote's. */
  context?: QuoteContext;
  lines: readonly {
    orderLineId: string;
    lineIndex: number;
    productId: string;
    variantId: string;
    quantity: number;
    unitPriceMinor: string;
  }[];
  designPayload: unknown;
  payloadCollectedAt: string;
  payloadExpiresAt: string;
  /** Absent only on legacy records; never reinterpret an old snapshot. */
  evidence?: PurchaseBindingEvidence;
};
export type PurchaseBindingEvidence =
  | { kind: 'provider_context'; country: string; marketId: string }
  | {
      kind: 'signed_offer_order_match';
      creatorAppId: string;
      checkoutTokenDigest: string;
      enforcementObservedAt: string;
      checkoutContext: null;
    };
/** Trusted composition qualifies the creator ID and current Function/artifact enforcement.
 * No browser input, mode flag or source name alone may implement this port.
 * Admission accepts the documented historical enforcement uncertainty, not an execution receipt.
 */
/** The store could not be verified for an order that otherwise qualifies: the order is read again later. */
export class CheckoutUnverifiedError extends Error {
  constructor(options?: ErrorOptions) {
    super('CHECKOUT_UNVERIFIED', options);
    this.name = 'CheckoutUnverifiedError';
  }
}
export interface SupportedCheckoutPurchasePort {
  /** Null: this order can never be admitted. Throws `CheckoutUnverifiedError` when the store is not verified now. */
  admit(input: { order: VerifiedOrder }): Promise<{
    creatorAppId: string;
    enforcementObservedAt: string;
  } | null>;
}
export type PurchaseObservation = {
  order: VerifiedOrder;
  bindings: readonly PurchaseBinding[];
  /** Why this read did not verify a binding (or the order); null when it verified. */
  exception: string | null;
  /** When a `PAID` order was paid; null for any other status. The store keeps the first one. */
  firstPaidAt: string | null;
};
export interface PurchasePorts {
  /** Omitted until origin and native enforcement admission have been qualified. */
  checkout?: SupportedCheckoutPurchasePort;
  orders: { read(input: { shopId: string; installationGeneration: string; orderId: string }): Promise<VerifiedOrder> };
  offers: {
    get(input: {
      shopId: string;
      installationGeneration: string;
      quoteId: string;
      authorizationSetId: string;
    }): Promise<HistoricalPurchaseOffer | null>;
  };
  store: { reconcile(observation: PurchaseObservation): Promise<unknown> };
}
