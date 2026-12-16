import type { Writable } from 'node:stream';
import { Counter, Gauge, Registry } from '@prometheus-io/client';
import pino from 'pino';

const EVENTS = new Set([
  'admin_authentication',
  'admin_config_rejected',
  'admin_request_failed',
  'system_request_failed',
  'artwork_request_timing',
  'buyer_request_failed',
  'buyer_request_rejected',
  'buyer_request_timing',
  'buyer_eligibility_products_failed',
  'customer_artwork_notification',
  'worker_started',
  'worker_stopped',
  'worker_start_failed',
  'worker_queue_fault',
  'worker_queue_fault_recovered',
  'worker_queue_fault_exit',
  'webhook_enqueued',
  'webhook_receipt_handed_over',
  'webhook_process_ok',
  'webhook_process_deferred',
  'webhook_process_failed',
  'refresh_process_ok',
  'refresh_process_failed',
  'signing_key_destruction',
  'public_config_drift',
  'queue_job_rejected',
  'queue_job_rejection_cleared',
  'lifecycle_credential_unavailable',
  'offline_credential_reauth_required',
  'offline_credential_refresh_refused_fleet',
  'offline_credential_refresh_unpersisted',
  'web_listen_failed',
  'publication_abandonment',
  'product_presence',
  'publication_preparation_stopped',
  'store_functions_blocking',
  'publication_request_timing',
  'config_request_timing',
  'request_origin_denied',
  'schema_ledger_drift',
  'schema_ledger_unavailable',
  'database_pool_client_error',
]);

/** A new store's checkout Functions: created without blocking, waiting, turned to blocking, or not. */
export const FUNCTION_BLOCKING_STAGES = [
  'CREATED_NON_BLOCKING',
  'WAITING',
  'PROMOTED',
  'STOPPED',
  'OWNER_ACTION_REQUIRED',
] as const;
export type FunctionBlockingStage = (typeof FUNCTION_BLOCKING_STAGES)[number];
export type RuntimeEvent =
  | 'admin_authentication'
  /** Info: a product configuration command was rejected (422) by one named validation rule. */
  | 'admin_config_rejected'
  /** Error: an admin API request failed unexpectedly (503); warn for a diagnosable 4xx. Names the route, error
   * class, own-code site, bounded provider code/kind, internal tenant id and the request's correlation id only. */
  | 'admin_request_failed'
  /** Error: a Shopify webhook or operator request failed unexpectedly (503); names the route, error class and own-code site only. */
  | 'system_request_failed'
  | 'artwork_request_timing'
  | 'buyer_request_failed'
  /** An expected 4xx outcome: buyer-actionable (info) or BUSY, transient and retryable (warn). */
  | 'buyer_request_rejected'
  | 'buyer_request_timing'
  /** Warn: some products of one batched storefront eligibility request could not be read and were left out of its
   * answer (the storefront treats them as unknown). Names the error class, own-code site and the two counts only;
   * never the shop or product ids. When every product fails the request fails instead (buyer_request_failed). */
  | 'buyer_eligibility_products_failed'
  | 'customer_artwork_notification'
  | 'worker_started'
  | 'worker_stopped'
  | 'worker_start_failed'
  /** Error: pg-boss reported a queue fault after start; /ready returns 503 while the fault is probed. */
  | 'worker_queue_fault'
  /** Info: a queue that pg-boss reported faulted passed its readiness probe again; /ready returns to 200. */
  | 'worker_queue_fault_recovered'
  /** Error: the queue stayed faulted past its recovery window; the worker stops and exits 1 so it is restarted. */
  | 'worker_queue_fault_exit'
  | 'webhook_enqueued'
  /** Info: a duplicate delivery found the webhook job failed and was acknowledged, because the purchase
   * recovery pass owns the order receipt (#903, #910). Names the inbox id only. */
  | 'webhook_receipt_handed_over'
  | 'webhook_process_ok'
  /** Info: the attempt left the delivery for a later attempt (not due, held or unverified); not processed. */
  | 'webhook_process_deferred'
  /** Warn while queue retries remain, error on the last attempt; `failureKind` names the cause. */
  | 'webhook_process_failed'
  | 'refresh_process_ok'
  | 'refresh_process_failed'
  | 'signing_key_destruction'
  | 'public_config_drift'
  | 'queue_job_rejected'
  /** Info: a held-row class that `queue_job_rejected` reported has no held rows left. */
  | 'queue_job_rejection_cleared'
  /** Warn: an active installation has no usable offline credential; it needs reauthorization, not a retry. */
  | 'lifecycle_credential_unavailable'
  /** Error: a shop's offline credential just became `reauth-required` (#790); once per transition. Names the
   * internal shop id, installation generation, failure kind and Shopify's HTTP status code only. */
  | 'offline_credential_reauth_required'
  /** Error: the fleet guard held a shop's terminal refresh refusal instead of clearing its credential, because
   * several shops were refused at once (#790); once per held refresh. Same fields as the reauth event. */
  | 'offline_credential_refresh_refused_fleet'
  /** Error: Shopify accepted a shop's refresh (retiring its stored refresh token) but the new pair was not stored
   * (#936), so the credential may next look refused (#790). Names the internal shop id and the stage only. */
  | 'offline_credential_refresh_unpersisted'
  /** Error: the web server could not bind its address; the process exits non-zero. */
  | 'web_listen_failed'
  /** #466 abandoned publication hold: restored/finalized at info; flagged/ambiguous/conflict at warn. */
  | 'publication_abandonment'
  /** Info (#945): the presence sweep marked setups whose Shopify product was deleted; names the internal shop id,
   * installation generation and how many were marked only. */
  | 'product_presence'
  /** Warn: a publish could not be prepared (Functions, release verification or signing); names the step only. */
  | 'publication_preparation_stopped'
  /** A new store's checkout Functions on the way to blockOnFailure (spec §6.2); names the stage only. */
  | 'store_functions_blocking'
  /** Info: one line per publish request, its total and its finite-stage timing spans. */
  | 'publication_request_timing'
  /** Info: one line per product configuration read, draft save or draft create, its total and its stage spans. */
  | 'config_request_timing'
  /** Warn: a write failed the same-origin check (403 Origin denied); names the method, path and Origin host only. */
  | 'request_origin_denied'
  /** Warn: the applied `schema_migrations` ledger differs from the migrations bundled in the image. */
  | 'schema_ledger_drift'
  /** Warn: the worker could not read `schema_migrations` (usually a missing grant), so drift is unchecked. */
  | 'schema_ledger_unavailable'
  /** Warn: Postgres ended one pooled connection (e.g. 57P01 while it restarts). pg has discarded that client and the
   * pool opens a new one on the next checkout, so the process keeps running (#920). Names the pool, error class and
   * code only; never the connection string or message. */
  | 'database_pool_client_error';

export const PUBLICATION_ABANDONMENT_OUTCOMES = [
  'restored',
  'flagged',
  'not_dispatched',
  'ambiguous',
  'conflict',
  'skipped',
  'finalized',
] as const;
export type PublicationAbandonmentOutcome = (typeof PUBLICATION_ABANDONMENT_OUTCOMES)[number];
const PUBLICATION_ABANDONMENT_REASONS = [
  'fields_written',
  'release_wait_after_writes',
  'acquisition_unsettled',
  'hold_not_owned',
  'product_changed',
  'claim_fenced',
  'claim_unsettled',
  'restore_ambiguous',
  'restore_conflict',
  'not_quiet',
  'superseded',
  'not_candidate',
  'observation_unavailable',
  'observation_empty',
  'credential_unavailable',
  'claim_in_flight',
] as const;
export type PublicationAbandonmentReason = (typeof PUBLICATION_ABANDONMENT_REASONS)[number];

const ADMIN_AUTH_STAGES = [
  'BEARER_MISSING',
  'BEARER_MALFORMED',
  'SESSION_TOKEN_SIGNATURE_REJECTED',
  'SESSION_TOKEN_AUDIENCE_REJECTED',
  'SESSION_TOKEN_TIME_REJECTED',
  'SESSION_TOKEN_FORMAT_REJECTED',
  'SESSION_TOKEN_REJECTED',
  'SESSION_IDENTITY_REJECTED',
  'AUTHENTICATED_ACTOR_REJECTED',
  'ONLINE_EXCHANGE_REFRESH_REQUIRED',
  'ONLINE_EXCHANGE_FAILED',
  'ONLINE_GRANT_MISMATCH',
  'INSTALLATION_PROVIDER_READ_FAILED',
  'INSTALLATION_PROVIDER_SHAPE_OR_IDENTITY_MISMATCH',
  'TENANT_READ_FAILED',
  'CURRENT_INSTALLATION_READ_FAILED',
  'TENANT_NOT_FOUND_OR_SHOP_ID_MISMATCH',
  'CURRENT_INSTALLATION_MISSING_OR_INACTIVE',
  'CURRENT_INSTALLATION_ID_MISMATCH',
  'INSTALLATION_BOOTSTRAP_IDENTITY_MISMATCH',
  'INSTALLATION_BOOTSTRAP_STALE_STATE',
  'INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED',
  'INSTALLATION_BOOTSTRAP_WRITE_FAILED',
  /** Uninstall webhook enrollment, run with the online grant after the installation read, failed. */
  'UNINSTALL_ENROLLMENT_FAILED',
  'INSTALLATION_BOOTSTRAP_CREATED_SUCCEEDED',
  'INSTALLATION_BOOTSTRAP_REUSED_SUCCEEDED',
  'INSTALLATION_BOOTSTRAP_REINSTALLED_SUCCEEDED',
  'ONLINE_EXCHANGE_SUCCEEDED',
  'INSTALLATION_PROVIDER_READ_SUCCEEDED',
  'TENANT_RECONCILIATION_SUCCEEDED',
  'AUTHENTICATION_SUCCEEDED',
  /** A verified online grant for the same shop, staff and session was reused within its expiry. */
  'ONLINE_GRANT_REUSED_SUCCEEDED',
  /** A recent installation observation was reused after its durable generation fence matched. */
  'INSTALLATION_OBSERVATION_REUSED_SUCCEEDED',
  /** #913: a background refresh replaced a reused installation observation (`durationMs`). */
  'INSTALLATION_REFRESH_AHEAD_SUCCEEDED',
  /** #913: a background refresh failed; the observation expires on its own (`durationMs`). */
  'INSTALLATION_REFRESH_AHEAD_FAILED',
  /** #913: a background refresh's online token was refused (401) after a newer exchange had replaced it (#480);
   * expected, so it carries no provider code and is logged at info (`durationMs`). */
  'INSTALLATION_REFRESH_AHEAD_SUPERSEDED',
  /** #913: a background refresh found the installation no longer valid; the shop was forgotten. */
  'INSTALLATION_REFRESH_AHEAD_REJECTED',
  'OFFLINE_BOOTSTRAP_INSTALLED_SUCCEEDED',
  'OFFLINE_BOOTSTRAP_EXISTING_SUCCEEDED',
  'OFFLINE_BOOTSTRAP_BUSY',
  'OFFLINE_BOOTSTRAP_UNRESOLVED',
  'OFFLINE_BOOTSTRAP_INACTIVE',
  'OFFLINE_BOOTSTRAP_REJECTED',
] as const;
export type AdminAuthenticationStage = (typeof ADMIN_AUTH_STAGES)[number];
/** Bounded Shopify failure codes; never a provider message or body. */
const ADMIN_PROVIDER_CODES = [
  'THROTTLED',
  'MAX_COST_EXCEEDED',
  'ACCESS_DENIED',
  'INTERNAL_SERVER_ERROR',
  'GRAPHQL_ERROR',
  'HTTP_400',
  'HTTP_401',
  'HTTP_403',
  'HTTP_429',
  'HTTP_5XX',
  'HTTP_OTHER',
  'TIMEOUT',
  'NETWORK',
] as const;
export type AdminProviderDiagnosticCode = (typeof ADMIN_PROVIDER_CODES)[number];

const ADMIN_CONFIG_ACTIONS = ['create', 'save', 'publish', 'reconcile', 'command'] as const;
export type AdminConfigAction = (typeof ADMIN_CONFIG_ACTIONS)[number];
/** The web app owns the code vocabulary; the log admits only its bounded upper-snake-case shape. */
const REJECTION_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export const ADMIN_FAILURE_ROUTES = [
  'catalog',
  'product-config',
  'product-config-command',
  'readiness',
  'billing',
  'setup-status',
  'methods',
  'method',
  'signing',
  'preferences',
  'merchant-media',
  'merchant-artwork',
  'artwork-link',
  'purchases',
] as const;
/** Non-user routes: Shopify webhook ingress, its per-request setup, and the operator metrics scrape. */
export const SYSTEM_FAILURE_ROUTES = ['shopify-webhook', 'shopify-webhook-setup', 'internal-metrics'] as const;
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
/** A code identifier, never message text. */
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Upper-case codes such as ECONNRESET, ERR_INVALID_ARG_TYPE or a PostgreSQL SQLSTATE (42P01). */
const ERROR_CODE = /^[A-Z0-9][A-Z0-9_]{2,63}$/;
/** A relative path into Insignia's own code and a line number; no absolute prefix, query or text. */
const ERROR_SITE =
  /^(?:@insignia\/)?[A-Za-z0-9_.[\]-]+(?:\/[A-Za-z0-9_.[\]-]+){0,15}\.(?:[cm]?js|[cm]?ts):[1-9][0-9]{0,6}$/;
/** An unexpected admin failure, reduced before it crosses into the log; see describeUnexpectedError. */
export type AdminFailureDiagnostic = {
  adminRoute: (typeof ADMIN_FAILURE_ROUTES)[number];
  httpMethod: (typeof HTTP_METHODS)[number];
  errorClass: string;
  errorCode?: string;
  errorSite?: string;
  /** Shared with the admin_authentication lines of the same request. */
  correlationId?: string;
  /** The Shopify answer behind the failure, as a bounded HTTP status class or GraphQL code. */
  providerCode?: AdminProviderDiagnosticCode;
  /** The failing error's own fixed kind or stage identifier (e.g. `http_error`), never its message. */
  errorKind?: string;
  /** The answered status when it is not 503; a 4xx is logged at warn. */
  httpStatus?: number;
  /** Internal tenant id (UUID). Logs never carry the shop domain. */
  shopId?: string;
};
export type UnexpectedErrorDiagnostic = Pick<AdminFailureDiagnostic, 'errorClass' | 'errorCode' | 'errorSite'>;
/** An unexpected webhook or operator failure: no method, correlation, shop, topic or payload. */
export type SystemFailureDiagnostic = UnexpectedErrorDiagnostic & {
  systemRoute: (typeof SYSTEM_FAILURE_ROUTES)[number];
};
function validUnexpectedError(f: UnexpectedErrorDiagnostic): boolean {
  return (
    typeof f.errorClass === 'string' &&
    ERROR_CLASS.test(f.errorClass) &&
    (f.errorCode === undefined || (typeof f.errorCode === 'string' && ERROR_CODE.test(f.errorCode))) &&
    (f.errorSite === undefined ||
      (typeof f.errorSite === 'string' && f.errorSite.length <= 200 && ERROR_SITE.test(f.errorSite)))
  );
}
function unexpectedErrorDetails(f: UnexpectedErrorDiagnostic): UnexpectedErrorDiagnostic {
  return {
    errorClass: f.errorClass,
    ...(f.errorCode === undefined ? {} : { errorCode: f.errorCode }),
    ...(f.errorSite === undefined ? {} : { errorSite: f.errorSite }),
  };
}

/** Every process-owned `pg` pool, by owner: a lost connection is logged under the pool that held it. */
export const DATABASE_POOLS = [
  'worker-core',
  'worker-artwork',
  'worker-signer',
  'worker-publication-hold',
  'web-runtime',
  'web-admin',
  'web-buyer',
  'web-purchase',
  'web-notification',
] as const;
/** Some products of one batched eligibility request failed: the first error, how many failed, of how many. */
export type EligibilityFailureDiagnostic = UnexpectedErrorDiagnostic & { failedProducts: number; products: number };
/** A pooled connection Postgres ended: the pool's name, the error's class and its SQLSTATE or socket code. */
export type DatabasePoolErrorDiagnostic = Pick<UnexpectedErrorDiagnostic, 'errorClass' | 'errorCode'> & {
  databasePool: (typeof DATABASE_POOLS)[number];
};

/** Logs each lost pooled connection as `database_pool_client_error`; see `reportPoolClientErrors`. A failing log line
 * is swallowed, since it runs inside pg's socket handler, where a throw would end the process. */
export function databasePoolErrorReporter(
  logger: Observability['logger'],
  databasePool: DatabasePoolErrorDiagnostic['databasePool'],
): (error: unknown) => void {
  return (error) => {
    try {
      const { errorClass, errorCode } = describeUnexpectedError(error);
      logger.warn('database_pool_client_error', {
        databasePoolError: { databasePool, errorClass, ...(errorCode === undefined ? {} : { errorCode }) },
      });
    } catch {
      // The lost connection is already discarded; only its log line is missing.
    }
  };
}

/** Reduce a stack frame location to a path relative to Insignia's own code, or null for a
 * third-party, runtime-internal or unrecognized frame. Only the path and line survive. */
function ownCodeSite(frame: string): string | null {
  const location = /\(?((?:file:\/\/)?\/[^\s()]*?)(?:\?[^\s():]*)?:(\d+):\d+\)?$/.exec(frame.trim());
  const [, located, line] = location ?? [];
  if (!located || !line) return null;
  const path = located.replace(/^file:\/\//, '');
  const modules = path.lastIndexOf('/node_modules/');
  let relative: string | null = null;
  if (modules >= 0) {
    const dependency = path.slice(modules + '/node_modules/'.length);
    if (dependency.startsWith('@insignia/')) relative = dependency;
  } else {
    const anchor = ['/apps/', '/packages/', '/dist/']
      .map((segment) => path.lastIndexOf(segment))
      .find((index) => index >= 0);
    if (anchor !== undefined) relative = path.slice(anchor + 1);
  }
  const site = relative ? `${relative}:${line}` : null;
  return site && site.length <= 200 && ERROR_SITE.test(site) ? site : null;
}

/** Name an unexpected error without its message: constructor name, a short code and the first
 * stack frame in Insignia's own code. Messages may carry shop, customer or provider text. */
/** The bounded provider code of a Shopify HTTP status; undefined when it is not one. */
export function httpProviderCode(status: unknown): AdminProviderDiagnosticCode | undefined {
  if (!Number.isInteger(status) || (status as number) < 100 || (status as number) > 599) return undefined;
  if (status === 400) return 'HTTP_400';
  if (status === 401) return 'HTTP_401';
  if (status === 403) return 'HTTP_403';
  if (status === 429) return 'HTTP_429';
  return (status as number) >= 500 ? 'HTTP_5XX' : 'HTTP_OTHER';
}

function isHttpErrorStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
}

/** The provider side of an admin failure: a bounded provider code from the error's own
 * `providerCode` or HTTP `status`, and its fixed `kind` or `stage` identifier. */
export function describeAdminFailureCause(error: unknown): Pick<AdminFailureDiagnostic, 'providerCode' | 'errorKind'> {
  if (typeof error !== 'object' || error === null) return {};
  const { providerCode, status, kind, stage } = error as Record<string, unknown>;
  const code =
    typeof providerCode === 'string' && (ADMIN_PROVIDER_CODES as readonly string[]).includes(providerCode)
      ? (providerCode as AdminProviderDiagnosticCode)
      : httpProviderCode(status);
  const identifier = [kind, stage].find((value) => typeof value === 'string' && ERROR_KIND.test(value));
  return {
    ...(code ? { providerCode: code } : {}),
    ...(identifier ? { errorKind: identifier as string } : {}),
  };
}
const ERROR_KIND = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;

export function describeUnexpectedError(error: unknown): UnexpectedErrorDiagnostic {
  if (typeof error !== 'object' || error === null) return { errorClass: 'Error' };
  const name: unknown = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const code: unknown = (error as { code?: unknown }).code;
  const stack: unknown = (error as { stack?: unknown }).stack;
  const site =
    typeof stack === 'string'
      ? stack
          .split('\n')
          .slice(1, 51)
          .map(ownCodeSite)
          .find((value) => value !== null)
      : undefined;
  return {
    errorClass: typeof name === 'string' && ERROR_CLASS.test(name) ? name : 'Error',
    ...(typeof code === 'string' && ERROR_CODE.test(code) ? { errorCode: code } : {}),
    ...(site ? { errorSite: site } : {}),
  };
}

const BUYER_STAGES = [
  'config',
  'sessions',
  'quote-proposals',
  'quotes',
  'designs',
  'cart-applications',
  'cart-state',
  'request',
  /** Guest (App Proxy) artwork upload, status and preview. */
  'artwork',
  /** Guest (App Proxy) artwork session issue. */
  'artwork-session',
  /** The emailed customer artwork link (bearer capability). */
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
  'ReleaseEvidenceExpired',
  'ReleaseEvidenceMismatch',
  'ReleaseEvidenceMissing',
  'ReleaseSourceUnavailable',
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
  'primary-context',
  'positions',
  'availability',
  'release-prepare',
  'readiness-observe',
  'release-observe',
  'release-read',
  'release-collect',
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
/** Which check refused an UNSUPPORTED_MARKET; one code per check (the application's MarketRefusalReason). */
export const MARKET_REFUSAL_REASONS = [
  'STOREFRONT_MARKET_UNAVAILABLE',
  'MARKET_NOT_PRIMARY',
  'COUNTRY_NOT_IN_PRIMARY_MARKET',
  'COUNTRY_UNRECOGNISED',
  'CURRENCY_UNSUPPORTED',
  'CURRENCY_MISMATCH',
  'EUR_COUNTRY_NOT_QUALIFIED',
  'EUR_PROFILE_UNAVAILABLE',
] as const;
function providerKinds<Reader extends string, Kind extends string>(
  reader: Reader,
  kinds: readonly Kind[],
): `${Reader}.${Kind}`[] {
  return kinds.map((kind): `${Reader}.${Kind}` => `${reader}.${kind}`);
}
/**
 * Which buyer-path Shopify read failed, and how: `<reader>.<kind>` from each reader's own fixed
 * error kinds. Never a provider message, URL, token or shop data.
 */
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
  ...providerKinds('primary_market', [
    'invalid_request',
    'credential_unavailable',
    'network',
    'provider_unavailable',
    'provider_error',
    'invalid_shape',
    'wrong_shop',
    'inactive_market',
    'incomplete_membership',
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
  ...providerKinds('catalog_context', ['missing', 'stale', 'wrong_identity', 'invalid'] as const),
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
  /** UNSUPPORTED_MARKET only. Shop configuration, never the buyer's country, IP or cart. */
  refusalReason?: (typeof MARKET_REFUSAL_REASONS)[number];
  /** Numeric Market IDs (digits only), present only when the check knew them. */
  storefrontMarketId?: string;
  primaryMarketId?: string;
  /** A provider read failure only: which reader failed and its fixed failure kind. */
  providerKind?: BuyerProviderKind;
};

// One summary per proposal/acceptance; at most 64 spans, each with finite vocabulary.
// Integer milliseconds cap the timing payload below 12 KiB. Spans overlap: never sum.
export type BuyerTimingSpan = {
  id: number;
  parentId: number | null;
  stage: NonNullable<BuyerFailureDiagnostic['proposalStage']>;
  offsetMs: number;
  durationMs: number;
  outcome: 'success' | 'failure' | 'unfinished';
};
/**
 * #962: why the Market availability branch answered or fell back. `answered` and `outside_market` are Market
 * answers, `failed` kept the refusal, and every other value means the shop-wide Admin check decided.
 */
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
/** #962: where the Storefront token came from: stored, reused from Shopify's list, created, or why none. */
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
  /** Whether a token this request created or reused sees any product (one id probe; no shop data). */
  seesProducts?: boolean;
};
export type BuyerTimingDiagnostic = {
  correlationId: string;
  operation: 'proposal' | 'acceptance' | 'renewal' | 'config';
  /** Transport cancellation at snapshot time does not prove a write did not commit. */
  outcome: 'success' | 'failure' | 'cancelled';
  totalMs: number;
  truncated: boolean;
  spans: BuyerTimingSpan[];
  /** #962: the request's last Market availability outcome, when it ran one. */
  market?: BuyerMarketDiagnostic;
};

/** The steps of one publish request (`POST .../config` action publish), in rough order. */
export const PUBLICATION_TIMING_STAGES = [
  'authentication',
  // #656 O3: the Partner subscription read, run alongside the fresh staff exchange; `eligibility` is the
  // decision that waits for it (or reads again).
  'partner-read',
  'product-read',
  'shop-currency',
  'eligibility',
  'preview-capture',
  'preview-verify',
  'preparation',
  'functions-setup',
  'release-verification',
  'release-collect',
  'signing',
  'command',
  'publication-prepare',
  'publication-advance',
  'activation-advance',
  'release-check',
  // #656 O4: one Shopify product status write (`productUpdate`), inside an activation advance.
  'status-write',
] as const;
export type PublicationTimingStage = (typeof PUBLICATION_TIMING_STAGES)[number];
/** #656 O4: the Shopify calls of a publish request's publication and activation advances, by kind. A
 * readback is an availability read after a status write in the same hold operation. */
export const PUBLICATION_CALL_KINDS = [
  'availability-read',
  'availability-readback',
  'status-write',
  'field-read',
  'field-write',
] as const;
export type PublicationCallKind = (typeof PUBLICATION_CALL_KINDS)[number];
/** Every call of one kind in a request: how many, their summed and longest duration, and how many failed.
 * Calls of one kind can overlap, so `totalMs` can exceed the request's own time. */
export type PublicationCallSummary = {
  kind: PublicationCallKind;
  count: number;
  totalMs: number;
  maxMs: number;
  failures: number;
};
export const PUBLICATION_TIMING_OUTCOMES = ['accepted', 'resend', 'conflict', 'invalid', 'refused', 'failure'] as const;
/** One summary per publish request; at most 64 spans. Spans nest and overlap: never sum them. */
export type PublicationTimingDiagnostic = {
  correlationId: string;
  outcome: (typeof PUBLICATION_TIMING_OUTCOMES)[number];
  /** The projected publication state of an accepted request (for example ACTIVE). */
  state?: string;
  totalMs: number;
  truncated: boolean;
  spans: {
    id: number;
    parentId: number | null;
    stage: PublicationTimingStage;
    offsetMs: number;
    durationMs: number;
    outcome: 'success' | 'failure' | 'unfinished';
  }[];
  /** #656 O4: one entry per call kind made, in PUBLICATION_CALL_KINDS order; absent when none was. */
  calls?: PublicationCallSummary[];
};

/** The steps of a product configuration read (GET), draft save or draft create (#713). */
export const CONFIG_TIMING_STAGES = [
  'authentication',
  'product-read',
  'shop-currency',
  'partner-read',
  'database-read',
  'transaction',
  // #945: on Free, whether the product chosen for Free still exists in Shopify (one identity read).
  'free-product-read',
] as const;
export type ConfigTimingStage = (typeof CONFIG_TIMING_STAGES)[number];
export const CONFIG_TIMING_OPERATIONS = ['read', 'save', 'create'] as const;
export const CONFIG_TIMING_OUTCOMES = ['success', 'not_found', 'conflict', 'invalid', 'refused', 'failure'] as const;
/** One summary per configuration request; at most 64 spans. Spans nest and overlap: never sum them.
 * The correlation id is the request's admin correlation id, shared with its authentication lines. */
export type ConfigTimingDiagnostic = {
  correlationId: string;
  operation: (typeof CONFIG_TIMING_OPERATIONS)[number];
  outcome: (typeof CONFIG_TIMING_OUTCOMES)[number];
  totalMs: number;
  truncated: boolean;
  spans: {
    id: number;
    parentId: number | null;
    stage: ConfigTimingStage;
    offsetMs: number;
    durationMs: number;
    outcome: 'success' | 'failure' | 'unfinished';
  }[];
};

const ARTWORK_OPERATIONS = ['begin', 'complete', 'status'] as const;
const ARTWORK_STATES = [
  'UPLOADING',
  'QUEUED',
  'INSPECTING',
  'PROMOTING',
  'USABLE',
  'REJECTED',
  'DELETING',
  'DELETED',
] as const;
export const ARTWORK_REQUEST_FAILURES = [
  'METHOD_NOT_ALLOWED',
  'AUTHENTICATION_REQUIRED',
  'AUTHENTICATION_UNAVAILABLE',
  'INVALID_DECLARATION',
  'INSPECTION_UNAVAILABLE',
  'INVALID_INPUT',
  'NOT_FOUND',
  'EXPIRED',
  'NOT_USABLE',
  'CONFLICT',
  'BUSY',
  'RATE_LIMITED',
  'UNAVAILABLE',
] as const;
/** One line per guest artwork begin/complete/status request, so a stalled check can be matched to its requests. */
export type ArtworkTimingDiagnostic = {
  correlationId: string;
  operation: (typeof ARTWORK_OPERATIONS)[number];
  outcome: 'success' | 'failure';
  httpStatus: number;
  totalMs: number;
  /** Opaque server-generated asset id; absent for begin failures. */
  assetId?: string;
  /** Asset state returned to the buyer (status/complete). */
  state?: (typeof ARTWORK_STATES)[number];
  failure?: (typeof ARTWORK_REQUEST_FAILURES)[number];
};

/** Every errorClass a non-buyer event may carry. RuntimeLogDetails types errorClass against this list,
 * so an emitter cannot introduce a class that the log envelope would silently drop. */
const RUNTIME_ERROR_CLASSES = [
  'CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE',
  'QueueStartupError',
  'ProcessingError',
  'RefreshError',
  'TransientPayloadExpired',
  'WebhookQueueExhausted',
  'TransientPayloadExpiredUnresolved',
  'PrivacyRetentionBlocked',
  'PrivacyReceiptUnprocessed',
  'UnknownPayloadRetentionBlocked',
  'UnsupportedPayloadRetentionBlocked',
  'UninstallRecoveryUnresolved',
  'WEBHOOK_RETENTION_UNAVAILABLE',
  'UNINSTALL_RECOVERY_UNAVAILABLE',
  'PURCHASE_RECOVERY_UNAVAILABLE',
  'PURCHASE_DISCOVERY_UNAVAILABLE',
  'PURCHASE_DISCOVERY_ORDER_SKIPPED',
  'PURCHASE_RECONCILIATION_UNAVAILABLE',
  'PURCHASE_PAYLOAD_CLEANUP_UNAVAILABLE',
  'ARTWORK_CLEANUP_UNAVAILABLE',
  'ARTWORK_CLEANUP_NEEDS_REVIEW',
  'MERCHANT_PREVIEW_CLEANUP_UNAVAILABLE',
  'BUYER_PAYLOAD_CLEANUP_UNAVAILABLE',
  'OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE',
  'SIGNING_KEY_DESTRUCTION_UNAVAILABLE',
  'PUBLICATION_ABANDONMENT_UNAVAILABLE',
  'PRODUCT_PRESENCE_UNAVAILABLE',
  'PUBLIC_CONFIG_DRIFT',
  'QueueRuntimeError',
  'UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE',
  'CUSTOMER_PRIVACY_CLEANUP_UNAVAILABLE',
  'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE',
  'SHOP_PRIVACY_FINALIZATION_UNAVAILABLE',
  'SHOP_PRIVACY_DEPENDENCY_PENDING',
  'ShopPrivacyAuthorityRequired',
  'USAGE_QUALIFICATION_UNAVAILABLE',
  'UNINSTALL_ENROLLMENT_UNAVAILABLE',
  'ARTWORK_RUNNER_UNAVAILABLE',
  'ARTWORK_RUNNER_ABORTED',
  'ARTWORK_RUNNER_DEADLINE',
  'LIFECYCLE_CREDENTIAL_MISSING',
  'LIFECYCLE_CREDENTIAL_REAUTH_REQUIRED',
  'LIFECYCLE_INSTALLATION_INACTIVE',
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'EACCES',
  'LISTEN_FAILED',
] as const;
export type RuntimeErrorClass = (typeof RUNTIME_ERROR_CLASSES)[number];

/**
 * Why a background job failed for one shop: `<source>.<kind>` from each source's own fixed codes.
 * Never a provider message, URL, token or shop domain.
 */
export const WORKER_FAILURE_KINDS = [
  ...providerKinds('order_read', [
    'invalid_request',
    'credential_unavailable',
    'access_denied',
    'throttled',
    'provider_unavailable',
    'order_unavailable',
    'provider_order_error',
    'invalid_provider_shape',
    'incomplete_order',
    'order_changed',
    'unsupported_edit',
  ] as const),
  ...providerKinds('credential', [
    'inactive',
    'missing',
    'reauth_required',
    'temporarily_unavailable',
    'busy',
    'stale',
    'expired',
    'domain_mismatch',
    'refresh_network_or_timeout',
    'refresh_rate_limited',
    'refresh_server_failure',
    'refresh_malformed_response',
    'refresh_unexpected_status',
    'refresh_invalid_request',
    'refresh_blocked',
    /** Why a credential became `reauth-required` (offline_credential_reauth_required, #790). */
    'refresh_terminal_invalid_refresh',
    'refresh_terminal_refused',
    'refresh_token_expired',
    /** An Admin 401 on a version a forced refresh stored under an hour ago (offline_credential_reauth_required, #912). */
    'forced_refresh_rejected',
    /** The fleet guard held a terminal refusal (offline_credential_refresh_refused_fleet, #790). */
    'refresh_refused_fleet',
    /** The fleet guard held that #912 bound instead (offline_credential_refresh_refused_fleet). */
    'forced_refresh_rejected_fleet',
  ] as const),
  'uninstall_subscription.unavailable',
  /** A durable purchase command refused the attempt by its fixed code (e.g. a lost claim). */
  ...providerKinds('purchase_state', ['not_found', 'conflict', 'invalid', 'locked', 'expired', 'not_ready'] as const),
  /** A privacy receipt the recovery pass could not stage, by SQLSTATE class (#863). */
  ...providerKinds('privacy_recovery', [
    'lock_unavailable',
    'canceled',
    'conflict',
    'data_invalid',
    'refused',
    'unexpected',
  ] as const),
  /** Not a classified failure; `errorSite` names where it was thrown. */
  'unexpected.error',
] as const;
export type WorkerFailureKind = (typeof WORKER_FAILURE_KINDS)[number];
const CREDENTIAL_STATES = ['active', 'refresh-in-progress', 'reauth-required', 'revoked', 'absent'] as const;
/** Why an accepted refresh was not stored (offline_credential_refresh_unpersisted, #936): the claim was no longer
 * this refresh's, or storing it failed twice. */
export const CREDENTIAL_UNPERSISTED_STAGES = ['claim_stale', 'store_failed'] as const;
export type CredentialUnpersistedStage = (typeof CREDENTIAL_UNPERSISTED_STAGES)[number];
export type CredentialStateDiagnostic = (typeof CREDENTIAL_STATES)[number];

export interface RuntimeLogDetails {
  timing?: BuyerTimingDiagnostic;
  artworkTiming?: ArtworkTimingDiagnostic;
  /** publication_request_timing only. */
  publicationTiming?: PublicationTimingDiagnostic;
  /** config_request_timing only. */
  configTiming?: ConfigTimingDiagnostic;
  buyerStage?: BuyerFailureDiagnostic['buyerStage'];
  proposalStage?: BuyerFailureDiagnostic['proposalStage'];
  refusalReason?: BuyerFailureDiagnostic['refusalReason'];
  providerKind?: BuyerFailureDiagnostic['providerKind'];
  storefrontMarketId?: string;
  primaryMarketId?: string;
  authStage?: AdminAuthenticationStage;
  providerCode?: AdminProviderDiagnosticCode;
  /** admin_authentication INSTALLATION_REFRESH_AHEAD_* only: the background refresh's duration. */
  durationMs?: number;
  /** admin_authentication INSTALLATION_REFRESH_AHEAD_FAILED, _SUPERSEDED and _REJECTED only: the bounded stage it
   * failed at. */
  failureStage?: AdminAuthenticationStage;
  /** admin_authentication only: the admin route template the request was for. */
  adminRoute?: AdminFailureDiagnostic['adminRoute'];
  configAction?: AdminConfigAction;
  rejectionCode?: string;
  /** admin_request_failed only. */
  adminFailure?: AdminFailureDiagnostic;
  /** system_request_failed only. */
  systemFailure?: SystemFailureDiagnostic;
  /** database_pool_client_error only. */
  databasePoolError?: DatabasePoolErrorDiagnostic;
  /** buyer_eligibility_products_failed only. */
  eligibilityFailure?: EligibilityFailureDiagnostic;
  correlationId?: string;
  inboxId?: string;
  shopId?: string;
  jobId?: string;
  topic?: string;
  queue?: string;
  attempt?: number;
  errorClass?: RuntimeErrorClass | BuyerFailureDiagnostic['errorClass'];
  count?: number;
  /** Worker failures for one shop (queue_job_rejected): the installation and the failure's fixed codes. */
  installationGeneration?: string;
  failureKind?: WorkerFailureKind;
  /** Shopify order-read failure's numeric HTTP status, when available. */
  httpStatus?: number;
  errorSite?: string;
  /** The shop's stored offline credential when the failure was reported; never its tokens. */
  credentialVersion?: string;
  credentialState?: CredentialStateDiagnostic;
  credentialAccessExpired?: boolean;
  /** offline_credential_refresh_unpersisted only. */
  unpersistedStage?: CredentialUnpersistedStage;
  /** publication_abandonment only: internal identifiers and bounded codes. */
  configId?: string;
  operationId?: string;
  outcome?: PublicationAbandonmentOutcome;
  reasons?: readonly PublicationAbandonmentReason[];
  /** publication_preparation_stopped only: a bounded upper-snake-case step name. */
  preparationStage?: string;
  /** store_functions_blocking only, with the `correlationId` of the request that ran the check. */
  functionBlockingStage?: FunctionBlockingStage;
  /** request_origin_denied only. */
  originDenial?: OriginDenialDiagnostic;
  /** schema_ledger_drift only: dbmate migration versions (digits). */
  schemaLedger?: { missingVersions: readonly string[]; unexpectedVersions: readonly string[] };
}

/** A refused same-origin check: request method, URL path (no query) and the Origin header's host. `none` means the
 * request had no Origin header and `invalid` that it could not be parsed. Never headers, cookies or tokens. */
export interface OriginDenialDiagnostic {
  httpMethod: (typeof HTTP_METHODS)[number];
  path?: string;
  originHost: string;
}
const ORIGIN_DENIAL_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/;
const ORIGIN_DENIAL_HOST = /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;

/** Whitelist the complete event envelope; no merchant payload or error object enters Pino. */
function safeDetails(input: RuntimeLogDetails): RuntimeLogDetails {
  const result: RuntimeLogDetails = {};
  for (const key of ['inboxId', 'shopId', 'jobId'] as const) {
    const value = input[key];
    if (typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
      result[key] = value;
  }
  if (input.topic === 'app/uninstalled') result.topic = input.topic;
  if (input.queue === 'insignia.shopify-webhook.v1' || input.queue === 'insignia.token-refresh.v1')
    result.queue = input.queue;
  if (RUNTIME_ERROR_CLASSES.includes(input.errorClass as RuntimeErrorClass)) result.errorClass = input.errorClass;
  for (const key of ['installationGeneration', 'credentialVersion'] as const) {
    const value = input[key];
    if (typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)) result[key] = value;
  }
  if (input.failureKind !== undefined && WORKER_FAILURE_KINDS.includes(input.failureKind))
    result.failureKind = input.failureKind;
  if (input.providerCode !== undefined && ADMIN_PROVIDER_CODES.includes(input.providerCode))
    result.providerCode = input.providerCode;
  if (isHttpErrorStatus(input.httpStatus)) result.httpStatus = input.httpStatus;
  if (typeof input.errorSite === 'string' && input.errorSite.length <= 200 && ERROR_SITE.test(input.errorSite))
    result.errorSite = input.errorSite;
  if (input.credentialState !== undefined && CREDENTIAL_STATES.includes(input.credentialState))
    result.credentialState = input.credentialState;
  if (typeof input.credentialAccessExpired === 'boolean')
    result.credentialAccessExpired = input.credentialAccessExpired;
  if (Number.isSafeInteger(input.count) && (input.count ?? -1) >= 0) result.count = input.count;
  if (Number.isInteger(input.attempt) && (input.attempt ?? -1) >= 0 && (input.attempt ?? 0) <= 1000)
    result.attempt = input.attempt;
  return result;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function artworkTimingDetails(t: ArtworkTimingDiagnostic | undefined) {
  if (
    !t ||
    !UUID.test(t.correlationId) ||
    !ARTWORK_OPERATIONS.includes(t.operation) ||
    !['success', 'failure'].includes(t.outcome) ||
    !Number.isInteger(t.httpStatus) ||
    t.httpStatus < 100 ||
    t.httpStatus > 599 ||
    !Number.isInteger(t.totalMs) ||
    t.totalMs < 0 ||
    t.totalMs > 86400000 ||
    (t.assetId !== undefined && !UUID.test(t.assetId)) ||
    (t.state !== undefined && !ARTWORK_STATES.includes(t.state)) ||
    (t.failure !== undefined && !ARTWORK_REQUEST_FAILURES.includes(t.failure))
  )
    throw new Error('Invalid artwork timing diagnostic');
  return {
    correlationId: t.correlationId,
    operation: t.operation,
    outcome: t.outcome,
    httpStatus: t.httpStatus,
    totalMs: t.totalMs,
    ...(t.assetId === undefined ? {} : { assetId: t.assetId }),
    ...(t.state === undefined ? {} : { state: t.state }),
    ...(t.failure === undefined ? {} : { failure: t.failure }),
  };
}

const timingMs = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 86400000;
function timingSpans<Stage extends string>(
  spans: { id: number; parentId: number | null; stage: Stage; offsetMs: number; durationMs: number; outcome: string }[],
  stages: readonly Stage[],
) {
  const ids = new Set<number>();
  return spans.map((s) => {
    if (
      !Number.isInteger(s.id) ||
      s.id < 1 ||
      s.id > 64 ||
      ids.has(s.id) ||
      (s.parentId !== null && !ids.has(s.parentId)) ||
      !stages.includes(s.stage) ||
      !timingMs(s.offsetMs) ||
      !timingMs(s.durationMs) ||
      !['success', 'failure', 'unfinished'].includes(s.outcome)
    )
      throw new Error('Invalid request timing span');
    ids.add(s.id);
    return {
      id: s.id,
      parentId: s.parentId,
      stage: s.stage,
      offsetMs: s.offsetMs,
      durationMs: s.durationMs,
      outcome: s.outcome,
    };
  });
}
function publicationTimingDetails(t: PublicationTimingDiagnostic | undefined) {
  if (
    !t ||
    typeof t.correlationId !== 'string' ||
    !UUID.test(t.correlationId) ||
    !PUBLICATION_TIMING_OUTCOMES.includes(t.outcome) ||
    (t.state !== undefined && (typeof t.state !== 'string' || !/^[A-Z][A-Z_]{0,63}$/.test(t.state))) ||
    !timingMs(t.totalMs) ||
    typeof t.truncated !== 'boolean' ||
    !Array.isArray(t.spans) ||
    t.spans.length > 64
  )
    throw new Error('Invalid publication timing diagnostic');
  let spans: ReturnType<typeof timingSpans<PublicationTimingStage>>;
  try {
    spans = timingSpans(t.spans, PUBLICATION_TIMING_STAGES);
  } catch {
    throw new Error('Invalid publication timing span');
  }
  const calls = t.calls === undefined ? undefined : publicationCalls(t.calls);
  return {
    correlationId: t.correlationId,
    outcome: t.outcome,
    ...(t.state === undefined ? {} : { state: t.state }),
    totalMs: t.totalMs,
    truncated: t.truncated,
    spans,
    ...(calls === undefined ? {} : { calls }),
  };
}
const callCount = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10000;
function publicationCalls(calls: unknown): PublicationCallSummary[] {
  const kinds = new Set<string>();
  if (!Array.isArray(calls) || calls.length > PUBLICATION_CALL_KINDS.length)
    throw new Error('Invalid publication timing calls');
  return calls.map((c: PublicationCallSummary) => {
    if (
      !c ||
      !PUBLICATION_CALL_KINDS.includes(c.kind) ||
      kinds.has(c.kind) ||
      !callCount(c.count) ||
      c.count < 1 ||
      !callCount(c.failures) ||
      c.failures > c.count ||
      !timingMs(c.totalMs) ||
      !timingMs(c.maxMs) ||
      c.maxMs > c.totalMs
    )
      throw new Error('Invalid publication timing calls');
    kinds.add(c.kind);
    return { kind: c.kind, count: c.count, totalMs: c.totalMs, maxMs: c.maxMs, failures: c.failures };
  });
}
function configTimingDetails(t: ConfigTimingDiagnostic | undefined) {
  if (
    !t ||
    typeof t.correlationId !== 'string' ||
    !UUID.test(t.correlationId) ||
    !CONFIG_TIMING_OPERATIONS.includes(t.operation) ||
    !CONFIG_TIMING_OUTCOMES.includes(t.outcome) ||
    !timingMs(t.totalMs) ||
    typeof t.truncated !== 'boolean' ||
    !Array.isArray(t.spans) ||
    t.spans.length > 64
  )
    throw new Error('Invalid config timing diagnostic');
  return {
    correlationId: t.correlationId,
    operation: t.operation,
    outcome: t.outcome,
    totalMs: t.totalMs,
    truncated: t.truncated,
    spans: timingSpans(t.spans, CONFIG_TIMING_STAGES),
  };
}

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

function eventDetails(event: RuntimeEvent, input: RuntimeLogDetails) {
  if (event === 'artwork_request_timing') return artworkTimingDetails(input.artworkTiming);
  if (event === 'publication_request_timing') return publicationTimingDetails(input.publicationTiming);
  if (event === 'config_request_timing') return configTimingDetails(input.configTiming);
  if (event === 'buyer_request_timing') {
    const t = input.timing;
    const ms = (v: number) => Number.isInteger(v) && v >= 0 && v <= 86400000;
    if (
      !t ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t.correlationId) ||
      !['proposal', 'acceptance', 'renewal', 'config'].includes(t.operation) ||
      !['success', 'failure', 'cancelled'].includes(t.outcome) ||
      !ms(t.totalMs) ||
      typeof t.truncated !== 'boolean' ||
      !Array.isArray(t.spans) ||
      t.spans.length > 64
    )
      throw new Error('Invalid buyer timing diagnostic');
    const ids = new Set<number>();
    const spans = t.spans.map((s) => {
      if (
        !Number.isInteger(s.id) ||
        s.id < 1 ||
        s.id > 64 ||
        ids.has(s.id) ||
        (s.parentId !== null && !ids.has(s.parentId)) ||
        !BUYER_PROPOSAL_FAILURE_STAGES.includes(s.stage) ||
        !ms(s.offsetMs) ||
        !ms(s.durationMs) ||
        !['success', 'failure', 'unfinished'].includes(s.outcome)
      )
        throw new Error('Invalid buyer timing span');
      ids.add(s.id);
      return {
        id: s.id,
        parentId: s.parentId,
        stage: s.stage,
        offsetMs: s.offsetMs,
        durationMs: s.durationMs,
        outcome: s.outcome,
      };
    });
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
  if (event === 'buyer_request_failed' || event === 'buyer_request_rejected') {
    if (
      !input.buyerStage ||
      !BUYER_STAGES.includes(input.buyerStage) ||
      !BUYER_FAILURES.includes(input.errorClass as BuyerFailureDiagnostic['errorClass']) ||
      typeof input.correlationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.correlationId)
    )
      throw new Error('Invalid buyer failure diagnostic');
    if (input.proposalStage !== undefined && !BUYER_PROPOSAL_FAILURE_STAGES.includes(input.proposalStage))
      throw new Error('Invalid buyer proposal failure stage');
    if (input.refusalReason !== undefined && !MARKET_REFUSAL_REASONS.includes(input.refusalReason))
      throw new Error('Invalid buyer market refusal reason');
    const marketId = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
    return {
      buyerStage: input.buyerStage,
      correlationId: input.correlationId,
      errorClass: input.errorClass,
      ...(input.proposalStage === undefined ? {} : { proposalStage: input.proposalStage }),
      ...(input.refusalReason === undefined ? {} : { refusalReason: input.refusalReason }),
      ...(marketId(input.storefrontMarketId) ? { storefrontMarketId: input.storefrontMarketId } : {}),
      ...(marketId(input.primaryMarketId) ? { primaryMarketId: input.primaryMarketId } : {}),
      // An unlisted kind is omitted rather than failing the whole diagnostic.
      ...(typeof input.providerKind === 'string' && BUYER_PROVIDER_KIND_SET.has(input.providerKind)
        ? { providerKind: input.providerKind }
        : {}),
    };
  }
  if (event === 'admin_config_rejected') {
    if (
      !ADMIN_CONFIG_ACTIONS.includes(input.configAction!) ||
      typeof input.rejectionCode !== 'string' ||
      !REJECTION_CODE.test(input.rejectionCode)
    )
      throw new Error('Invalid configuration rejection diagnostic');
    return { configAction: input.configAction, rejectionCode: input.rejectionCode };
  }
  if (event === 'admin_request_failed') {
    const f = input.adminFailure;
    if (
      !f ||
      !ADMIN_FAILURE_ROUTES.includes(f.adminRoute) ||
      !HTTP_METHODS.includes(f.httpMethod) ||
      !validUnexpectedError(f) ||
      (f.correlationId !== undefined && (typeof f.correlationId !== 'string' || !UUID.test(f.correlationId))) ||
      (f.providerCode !== undefined && !ADMIN_PROVIDER_CODES.includes(f.providerCode)) ||
      (f.errorKind !== undefined && (typeof f.errorKind !== 'string' || !ERROR_KIND.test(f.errorKind))) ||
      (f.httpStatus !== undefined && !isHttpErrorStatus(f.httpStatus)) ||
      (f.shopId !== undefined && (typeof f.shopId !== 'string' || !UUID.test(f.shopId)))
    )
      throw new Error('Invalid admin failure diagnostic');
    return {
      adminRoute: f.adminRoute,
      httpMethod: f.httpMethod,
      ...unexpectedErrorDetails(f),
      ...(f.correlationId === undefined ? {} : { correlationId: f.correlationId }),
      ...(f.providerCode === undefined ? {} : { providerCode: f.providerCode }),
      ...(f.errorKind === undefined ? {} : { errorKind: f.errorKind }),
      ...(f.httpStatus === undefined ? {} : { httpStatus: f.httpStatus }),
      ...(f.shopId === undefined ? {} : { shopId: f.shopId }),
    };
  }
  if (event === 'system_request_failed') {
    const f = input.systemFailure;
    if (!f || !SYSTEM_FAILURE_ROUTES.includes(f.systemRoute) || !validUnexpectedError(f))
      throw new Error('Invalid system failure diagnostic');
    return { systemRoute: f.systemRoute, ...unexpectedErrorDetails(f) };
  }
  if (event === 'buyer_eligibility_products_failed') {
    const f = input.eligibilityFailure;
    // Counts only; the batch cap (BUYER_ELIGIBILITY_BATCH_MAX in the contracts package) is the service's to enforce.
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
  if (event === 'database_pool_client_error') {
    const f = input.databasePoolError;
    if (
      !f ||
      !DATABASE_POOLS.includes(f.databasePool) ||
      !validUnexpectedError({ errorClass: f.errorClass, errorCode: f.errorCode })
    )
      throw new Error('Invalid database pool diagnostic');
    return {
      databasePool: f.databasePool,
      errorClass: f.errorClass,
      ...(f.errorCode === undefined ? {} : { errorCode: f.errorCode }),
    };
  }
  if (event === 'offline_credential_refresh_unpersisted') {
    if (
      typeof input.shopId !== 'string' ||
      !UUID.test(input.shopId) ||
      !CREDENTIAL_UNPERSISTED_STAGES.includes(input.unpersistedStage as CredentialUnpersistedStage)
    )
      throw new Error('Invalid unpersisted refresh diagnostic');
    return { shopId: input.shopId, unpersistedStage: input.unpersistedStage };
  }
  if (event === 'request_origin_denied') {
    const d = input.originDenial;
    if (
      !d ||
      !HTTP_METHODS.includes(d.httpMethod) ||
      (d.path !== undefined && (typeof d.path !== 'string' || !ORIGIN_DENIAL_PATH.test(d.path))) ||
      typeof d.originHost !== 'string' ||
      !ORIGIN_DENIAL_HOST.test(d.originHost)
    )
      throw new Error('Invalid origin denial diagnostic');
    return { httpMethod: d.httpMethod, ...(d.path === undefined ? {} : { path: d.path }), originHost: d.originHost };
  }
  if (event === 'schema_ledger_drift') {
    const ledger = input.schemaLedger;
    const versions = (value: unknown): value is readonly string[] =>
      Array.isArray(value) &&
      value.length <= 1000 &&
      value.every((version) => typeof version === 'string' && /^[0-9]{1,20}$/.test(version));
    if (!ledger || !versions(ledger.missingVersions) || !versions(ledger.unexpectedVersions))
      throw new Error('Invalid schema ledger diagnostic');
    return { missingVersions: [...ledger.missingVersions], unexpectedVersions: [...ledger.unexpectedVersions] };
  }
  if (event === 'store_functions_blocking') {
    if (!FUNCTION_BLOCKING_STAGES.includes(input.functionBlockingStage as FunctionBlockingStage))
      throw new Error('Invalid Function blocking diagnostic');
    const { correlationId } = input;
    if (correlationId !== undefined && (typeof correlationId !== 'string' || !UUID.test(correlationId)))
      throw new Error('Invalid Function blocking correlation');
    return {
      functionBlockingStage: input.functionBlockingStage,
      ...(correlationId === undefined ? {} : { correlationId }),
    };
  }
  if (event === 'publication_preparation_stopped') {
    if (typeof input.preparationStage !== 'string' || !REJECTION_CODE.test(input.preparationStage))
      throw new Error('Invalid publication preparation diagnostic');
    return { preparationStage: input.preparationStage };
  }
  if (event === 'publication_abandonment') {
    const id = /^[A-Za-z0-9_-]{1,128}$/;
    if (
      typeof input.shopId !== 'string' ||
      !id.test(input.shopId) ||
      typeof input.configId !== 'string' ||
      !id.test(input.configId) ||
      typeof input.operationId !== 'string' ||
      !id.test(input.operationId) ||
      !PUBLICATION_ABANDONMENT_OUTCOMES.includes(input.outcome!) ||
      !Array.isArray(input.reasons) ||
      input.reasons.length > 8 ||
      !input.reasons.every((reason) => PUBLICATION_ABANDONMENT_REASONS.includes(reason))
    )
      throw new Error('Invalid publication abandonment diagnostic');
    return {
      shopId: input.shopId,
      configId: input.configId,
      operationId: input.operationId,
      outcome: input.outcome,
      reasons: [...input.reasons],
    };
  }
  if (event !== 'admin_authentication') return safeDetails(input);
  if (
    !ADMIN_AUTH_STAGES.includes(input.authStage!) ||
    typeof input.correlationId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.correlationId)
  )
    throw new Error('Invalid authentication diagnostic');
  if (input.providerCode !== undefined && !ADMIN_PROVIDER_CODES.includes(input.providerCode))
    throw new Error('Invalid authentication provider code');
  if (input.adminRoute !== undefined && !ADMIN_FAILURE_ROUTES.includes(input.adminRoute))
    throw new Error('Invalid authentication route');
  if (
    input.durationMs !== undefined &&
    (!input.authStage!.startsWith('INSTALLATION_REFRESH_AHEAD_') ||
      typeof input.durationMs !== 'number' ||
      !Number.isFinite(input.durationMs) ||
      input.durationMs < 0)
  )
    throw new Error('Invalid authentication duration');
  if (
    input.failureStage !== undefined &&
    ((input.authStage !== 'INSTALLATION_REFRESH_AHEAD_FAILED' &&
      input.authStage !== 'INSTALLATION_REFRESH_AHEAD_SUPERSEDED' &&
      input.authStage !== 'INSTALLATION_REFRESH_AHEAD_REJECTED') ||
      !ADMIN_AUTH_STAGES.includes(input.failureStage))
  )
    throw new Error('Invalid authentication failure stage');
  return {
    authStage: input.authStage,
    ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
    ...(input.failureStage === undefined ? {} : { failureStage: input.failureStage }),
    ...(input.durationMs === undefined ? {} : { durationMs: Math.round(input.durationMs) }),
    ...(input.adminRoute === undefined ? {} : { adminRoute: input.adminRoute }),
    correlationId: input.correlationId,
    statusClass:
      input.authStage === 'ONLINE_EXCHANGE_REFRESH_REQUIRED'
        ? 'refresh'
        : input.authStage!.endsWith('_SUCCEEDED')
          ? 'success'
          : 'failure',
  };
}

export type WebhookOutcome = 'received' | 'duplicate' | 'rejected' | 'enqueue_failure';
export type InboxOutcome = 'success' | 'failure' | 'deferred';
export type QueueOutcome = 'retry' | 'failure';
export type UsageQualificationOutcome = 'success' | 'failure';
export type RefreshOutcome = 'success' | 'transient' | 'reauth_required';
export type ResolutionOutcome = 'resolved' | 'unresolved' | 'failed';

function checkedOutcome<T extends string>(allowed: readonly T[], value: T): T {
  if (!allowed.includes(value)) throw new Error('Invalid bounded metric outcome');
  return value;
}

export function createObservability(options: { stream?: Writable; level?: 'debug' | 'info' | 'warn' | 'error' } = {}) {
  const registry = new Registry();
  const rawLogger = pino(
    {
      level: options.level ?? 'info',
      base: undefined,
      redact: {
        paths: [
          'authorization',
          'headers.authorization',
          'clientSecret',
          'hmac',
          'accessToken',
          'refreshToken',
          'wrappingKey',
          'rawBody',
          'payload',
        ],
        censor: '[REDACTED]',
      },
    },
    options.stream,
  );

  const logger = {
    info(event: RuntimeEvent, details: RuntimeLogDetails = {}) {
      if (!EVENTS.has(event)) throw new Error('Invalid runtime event');
      rawLogger.info({ event, ...eventDetails(event, details) });
    },
    warn(event: RuntimeEvent, details: RuntimeLogDetails = {}) {
      if (!EVENTS.has(event)) throw new Error('Invalid runtime event');
      rawLogger.warn({ event, ...eventDetails(event, details) });
    },
    error(event: RuntimeEvent, details: RuntimeLogDetails = {}) {
      if (!EVENTS.has(event)) throw new Error('Invalid runtime event');
      rawLogger.error({ event, ...eventDetails(event, details) });
    },
  };

  const webhook = new Counter({
    name: 'insignia_webhook_total',
    help: 'Webhook ingress outcomes',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const inbox = new Counter({
    name: 'insignia_inbox_processing_total',
    help: 'Durable inbox processing outcomes',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const queue = new Counter({
    name: 'insignia_queue_attempt_total',
    help: 'Queue retry or terminal failure',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const refresh = new Counter({
    name: 'insignia_credential_refresh_total',
    help: 'Credential refresh outcomes',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const refreshContention = new Counter({
    name: 'insignia_refresh_claim_contention_total',
    help: 'Serialized refresh claim contention',
    registers: [registry],
  });
  const resolution = new Counter({
    name: 'insignia_inbox_ingress_resolution_total',
    help: 'Inbox resolution observed after accepted ingress',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const usageQualification = new Counter({
    name: 'insignia_usage_qualification_pass_total',
    help: 'Completed usage qualification passes, not billed usage',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const abandonment = new Counter({
    name: 'insignia_publication_abandonment_total',
    help: 'Abandoned publication hold outcomes',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const flaggedHolds = new Gauge({
    name: 'insignia_publication_holds_flagged',
    help: 'Publication availability holds waiting for the operator',
    registers: [registry],
  });
  const artworkCleanupReview = new Gauge({
    name: 'insignia_artwork_cleanup_review_rows',
    help: 'Artwork rows whose cleanup failed 12 consecutive times and needs review',
    registers: [registry],
  });
  const backlog = new Gauge({
    name: 'insignia_unresolved_inbox_backlog',
    help: 'Number of unresolved inbox rows',
    registers: [registry],
  });

  const metrics = {
    usageQualification(outcome: UsageQualificationOutcome) {
      usageQualification.labels(checkedOutcome(['success', 'failure'], outcome)).inc();
    },
    webhook(outcome: WebhookOutcome) {
      webhook.labels(checkedOutcome(['received', 'duplicate', 'rejected', 'enqueue_failure'], outcome)).inc();
    },
    inbox(outcome: InboxOutcome) {
      inbox.labels(checkedOutcome(['success', 'failure', 'deferred'], outcome)).inc();
    },
    queue(outcome: QueueOutcome) {
      queue.labels(checkedOutcome(['retry', 'failure'], outcome)).inc();
    },
    refresh(outcome: RefreshOutcome) {
      refresh.labels(checkedOutcome(['success', 'transient', 'reauth_required'], outcome)).inc();
    },
    refreshContention() {
      refreshContention.inc();
    },
    resolution(outcome: ResolutionOutcome) {
      resolution.labels(checkedOutcome(['resolved', 'unresolved', 'failed'], outcome)).inc();
    },
    publicationAbandonment(outcome: PublicationAbandonmentOutcome) {
      abandonment.labels(checkedOutcome(PUBLICATION_ABANDONMENT_OUTCOMES, outcome)).inc();
    },
    publicationHoldsFlagged(count: number) {
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid flagged hold count');
      flaggedHolds.set(count);
    },
    artworkCleanupReview(count: number) {
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid artwork cleanup review count');
      artworkCleanupReview.set(count);
    },
    unresolvedBacklog(count: number) {
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid unresolved backlog');
      backlog.set(count);
    },
  };
  return { logger, metrics, registry };
}

export type Observability = ReturnType<typeof createObservability>;
