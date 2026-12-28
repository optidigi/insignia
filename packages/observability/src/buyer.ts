import {
  type ErrorStore,
  providerKinds,
  type UnexpectedErrorDiagnostic,
  UUID,
  unexpectedErrorDetails,
  validUnexpectedError,
} from './errors.js';
import type { RuntimeLogDetails } from './events.js';
import { timingMs, timingSpans } from './request-timing.js';

const BUYER_STAGES = [
  'config',
  'sessions',
  'quote-proposals',
  'quotes',
  'designs',
  'cart-applications',
  'cart-state',
  'request',
  'artwork',
  'artwork-session',
  'customer-artwork',
] as const;
const BUYER_FAILURES = [
  'ReviewRequired',
  'UnsupportedMarket',
  'ArtworkExpired',
  'PositionInvalid',
  'ProductUnavailable',
  'CountryRequired',
  'EntitlementDenied',
  'CapacityExceeded',
  'SessionQuotaExhausted',
  'ShopDayChanged',
  'DatabaseLockTimeout',
  'DatabaseQueryTimeout',
  'DatabasePermissionDenied',
  'ProviderReadUnavailable',
  'StoreObservationExpired',
  'StoreReleaseMismatch',
  'EntitlementObservationUnavailable',
  'SignerUnavailable',
  'PublicConfigDrift',
  'TypeError',
  'UnexpectedFailure',
] as const;
export const BUYER_PROPOSAL_FAILURE_STAGES = [
  'request-setup',
  'prepare',
  'native-configuration',
  'positions',
  'availability',
  'readiness-observe',
  'release-observe',
  'public-config',
  'function-ownership',
  'presentation',
  'current-readiness',
  'tenant',
  'shop',
  'entitlement',
  'revision',
  'artwork',
  'variant',
  'private-retention',
  'persistence',
  'owned-history',
  'response-projection',
  'response-validation',
  'ambiguous',
] as const;
export const MARKET_REFUSAL_REASONS = [
  'STOREFRONT_MARKET_UNAVAILABLE',
  'COUNTRY_UNRECOGNISED',
  'CURRENCY_UNSUPPORTED',
  'CURRENCY_RATE_UNAVAILABLE',
] as const;
/** `<reader>.<kind>` from each reader's fixed error kinds: never a provider message, URL, token or shop data. */
export const BUYER_PROVIDER_KINDS = [
  ...providerKinds('variant_availability', [
    'invalid_request',
    'credential_unavailable',
    'provider_unavailable',
    'provider_error',
    'invalid_provider_shape',
    'wrong_identity',
  ] as const),
  ...providerKinds('contextual_pricing', [
    'invalid_request',
    'credential_missing',
    'credential_inactive',
    'reauth_required',
    'unauthorized',
    'forbidden',
    'throttled',
    'network_or_timeout',
    'provider_unavailable',
    'graphql_error',
    'missing_variant',
    'product_mismatch',
    'invalid_provider_shape',
    'invalid_money',
    'stale_snapshot',
  ] as const),
  ...providerKinds('shop_context', [
    'invalid_request',
    'credential_unavailable',
    'network',
    'provider_unavailable',
    'provider_error',
    'invalid_shape',
    'wrong_shop',
  ] as const),
  ...providerKinds('partner_subscription', [
    'invalid_request',
    'auth_or_permission',
    'app_not_public',
    'shop_not_found',
    'feature_unavailable',
    'rate_limited',
    'network_or_timeout',
    'provider_unavailable',
    'provider_error',
    'malformed_response',
  ] as const),
  ...providerKinds('catalog_context', ['missing', 'stale', 'wrong_identity', 'invalid', 'rate_conflict'] as const),
  ...providerKinds('catalog', [
    'credential_unavailable',
    'http_error',
    'missing_body',
    'too_large',
    'invalid_json',
    'graphql_error',
    'invalid_shape',
  ] as const),
  ...providerKinds('shopify_admin', [
    'timeout',
    'throttled',
    'http_5xx',
    'internal_server_error',
    'network',
    'unavailable',
  ] as const),
];
export type BuyerProviderKind = (typeof BUYER_PROVIDER_KINDS)[number];
const BUYER_PROVIDER_KIND_SET: ReadonlySet<string> = new Set(BUYER_PROVIDER_KINDS);
export type BuyerFailureDiagnostic = {
  proposalStage?: (typeof BUYER_PROPOSAL_FAILURE_STAGES)[number];
  correlationId: string;
  buyerStage: (typeof BUYER_STAGES)[number];
  errorClass: (typeof BUYER_FAILURES)[number];
  /** Shop configuration, never the buyer's country, IP or cart. */
  refusalReason?: (typeof MARKET_REFUSAL_REASONS)[number];
  storefrontMarketId?: string;
  providerKind?: BuyerProviderKind;
  /** Never logged. */
  store?: ErrorStore | undefined;
} & Pick<UnexpectedErrorDiagnostic, 'errorSite' | 'errorFunction'>;

// At most 64 spans, under 12 KiB. Spans overlap: never sum them.
export type BuyerTimingSpan = {
  id: number;
  parentId: number | null;
  stage: NonNullable<BuyerFailureDiagnostic['proposalStage']>;
  offsetMs: number;
  durationMs: number;
  outcome: 'success' | 'failure' | 'unfinished';
};
/** `answered` and `outside_market` are Market answers, `failed` kept the refusal; after any other value the
 * shop-wide Admin check decided. */
export const BUYER_MARKET_AVAILABILITY_OUTCOMES = [
  'answered',
  'outside_market',
  'no_scope',
  'store_unavailable',
  'no_token',
  'token_rejected',
  'channel_locked',
  'not_visible',
  'throttled',
  'provider_unavailable',
  'budget',
  'failed',
] as const;
export const STOREFRONT_TOKEN_OUTCOMES = [
  'stored',
  'reused',
  'created',
  'lost_race',
  'create_failed',
  'blocked',
  'inactive',
] as const;
export type BuyerMarketDiagnostic = {
  market: (typeof BUYER_MARKET_AVAILABILITY_OUTCOMES)[number];
  token?: (typeof STOREFRONT_TOKEN_OUTCOMES)[number];
  /** One id probe; no shop data. */
  seesProducts?: boolean;
};
export type BuyerTimingDiagnostic = {
  correlationId: string;
  operation: 'proposal' | 'acceptance' | 'renewal' | 'config';
  /** Cancellation at snapshot time doesn't prove that a write did not commit. */
  outcome: 'success' | 'failure' | 'cancelled';
  totalMs: number;
  truncated: boolean;
  spans: BuyerTimingSpan[];
  market?: BuyerMarketDiagnostic;
};

export type EligibilityFailureDiagnostic = UnexpectedErrorDiagnostic & { failedProducts: number; products: number };
function marketDetails(market: BuyerMarketDiagnostic): BuyerMarketDiagnostic {
  if (
    !market ||
    !BUYER_MARKET_AVAILABILITY_OUTCOMES.includes(market.market) ||
    (market.token !== undefined && !STOREFRONT_TOKEN_OUTCOMES.includes(market.token)) ||
    (market.seesProducts !== undefined && typeof market.seesProducts !== 'boolean')
  )
    throw new Error('Invalid buyer timing market outcome');
  return {
    market: market.market,
    ...(market.token === undefined ? {} : { token: market.token }),
    ...(market.seesProducts === undefined ? {} : { seesProducts: market.seesProducts }),
  };
}

export function buyerTimingDetails(input: RuntimeLogDetails) {
  const t = input.timing;
  if (
    !t ||
    !UUID.test(t.correlationId) ||
    !['proposal', 'acceptance', 'renewal', 'config'].includes(t.operation) ||
    !['success', 'failure', 'cancelled'].includes(t.outcome) ||
    !timingMs(t.totalMs) ||
    typeof t.truncated !== 'boolean' ||
    !Array.isArray(t.spans) ||
    t.spans.length > 64
  )
    throw new Error('Invalid buyer timing diagnostic');
  let spans: ReturnType<typeof timingSpans<(typeof BUYER_PROPOSAL_FAILURE_STAGES)[number]>>;
  try {
    spans = timingSpans(t.spans, BUYER_PROPOSAL_FAILURE_STAGES);
  } catch {
    throw new Error('Invalid buyer timing span');
  }
  return {
    correlationId: t.correlationId,
    operation: t.operation,
    outcome: t.outcome,
    totalMs: t.totalMs,
    truncated: t.truncated,
    spans,
    ...(t.market === undefined ? {} : { market: marketDetails(t.market) }),
  };
}
export function buyerFailureDetails(input: RuntimeLogDetails) {
  if (
    !input.buyerStage ||
    !BUYER_STAGES.includes(input.buyerStage) ||
    !BUYER_FAILURES.includes(input.errorClass as BuyerFailureDiagnostic['errorClass']) ||
    typeof input.correlationId !== 'string' ||
    !UUID.test(input.correlationId)
  )
    throw new Error('Invalid buyer failure diagnostic');
  if (input.proposalStage !== undefined && !BUYER_PROPOSAL_FAILURE_STAGES.includes(input.proposalStage))
    throw new Error('Invalid buyer proposal failure stage');
  if (input.refusalReason !== undefined && !MARKET_REFUSAL_REASONS.includes(input.refusalReason))
    throw new Error('Invalid buyer market refusal reason');
  const { errorSite, errorFunction } = input;
  if (!validUnexpectedError({ errorClass: 'Error', errorSite, errorFunction }))
    throw new Error('Invalid buyer failure site');
  const marketId = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
  return {
    buyerStage: input.buyerStage,
    correlationId: input.correlationId,
    errorClass: input.errorClass,
    ...(input.proposalStage === undefined ? {} : { proposalStage: input.proposalStage }),
    ...(input.refusalReason === undefined ? {} : { refusalReason: input.refusalReason }),
    ...(marketId(input.storefrontMarketId) ? { storefrontMarketId: input.storefrontMarketId } : {}),
    // An unlisted kind is omitted rather than failing the whole diagnostic.
    ...(typeof input.providerKind === 'string' && BUYER_PROVIDER_KIND_SET.has(input.providerKind)
      ? { providerKind: input.providerKind }
      : {}),
    ...(errorSite === undefined ? {} : { errorSite }),
    ...(errorFunction === undefined ? {} : { errorFunction }),
  };
}
export function eligibilityFailureDetails(input: RuntimeLogDetails) {
  const f = input.eligibilityFailure;
  if (
    !f ||
    !validUnexpectedError(f) ||
    !Number.isSafeInteger(f.failedProducts) ||
    !Number.isSafeInteger(f.products) ||
    f.failedProducts < 1 ||
    f.failedProducts > f.products
  )
    throw new Error('Invalid eligibility failure diagnostic');
  return { ...unexpectedErrorDetails(f), failedProducts: f.failedProducts, products: f.products };
}
