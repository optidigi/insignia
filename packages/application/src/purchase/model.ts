import type { AcceptedQuote, QuoteAuthorizationSet, QuoteContext, QuoteIssuanceWindow } from '../quote/accept-quote.js';
import type { AcceptedShopifyApiVersion } from '../shopify/api-version.js';

/** Supplied only by an independently authenticated, fully paginated provider read. */
export type VerifiedOrder = {
  shopId: string;
  installationGeneration: string;
  orderId: string;
  /** Never customer identity. */
  orderName?: string | null;
  createdAt: string;
  updatedAt: string;
  observedAt: string;
  currency: string;
  country: string | null;
  marketId: string | null;
  contextVerified: boolean;
  /** Origin and correlation only, not a validation execution receipt. */
  checkoutOrigin?: {
    creatorAppId: string | null;
    sourceName: string | null;
    checkoutTokenDigest: string | null;
  };
  totalPriceMinor: string;
  test: boolean;
  edited: boolean;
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
  /** Set by a renewal; absent for the set issued at acceptance (the quote's). */
  context?: QuoteContext;
  publicKey: Uint8Array;
  keyRevokedAt: string | null;
  installationWindow: { generation: string; startedAt: string; deactivatedAt: string | null };
  /** Original collection deadlines, never reconstructed from current config. */
  designPayload: unknown;
  payloadCollectedAt: string;
  payloadExpiresAt: string;
};
export type PurchaseBinding = {
  quoteId: string;
  authorizationSetId: string;
  quote: AcceptedQuote;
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
      checkoutContext: null;
    };
export type PurchaseObservation = {
  order: VerifiedOrder;
  bindings: readonly PurchaseBinding[];
  exception: string | null;
  /** Null unless `PAID`; the store keeps the first one. */
  firstPaidAt: string | null;
};
export interface PurchasePorts {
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
