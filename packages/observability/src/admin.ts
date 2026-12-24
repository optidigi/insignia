import {
  ERROR_KIND,
  HTTP_METHODS,
  isHttpErrorStatus,
  type UnexpectedErrorDiagnostic,
  UUID,
  unexpectedErrorDetails,
  validUnexpectedError,
} from './errors.js';
import type { RuntimeLogDetails } from './events.js';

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
  /** An online exchange went ahead at its 2 s limit while a publish call of its staff session was still in flight;
   * Shopify may refuse that call. Logged at info under the exchanging request's correlation id. */
  'ONLINE_EXCHANGE_WAIT_LIMIT_REACHED',
  /** An online exchange was still unanswered after 2 s, so the session's publish calls no longer wait for it. */
  'PUBLISH_CALL_WAIT_LIMIT_REACHED',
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
export const ADMIN_PROVIDER_CODES = [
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
export const REJECTION_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export const ADMIN_FAILURE_ROUTES = [
  'catalog',
  'product-config',
  'product-config-command',
  'readiness',
  'billing',
  'setup-status',
  'included-products',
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
/** An unexpected admin failure, reduced before it crosses into the log; see describeUnexpectedError. */
export type AdminFailureDiagnostic = UnexpectedErrorDiagnostic & {
  adminRoute: (typeof ADMIN_FAILURE_ROUTES)[number];
  httpMethod: (typeof HTTP_METHODS)[number];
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
/** An unexpected webhook or operator failure: no method, correlation, shop, topic or payload. */
export type SystemFailureDiagnostic = UnexpectedErrorDiagnostic & {
  systemRoute: (typeof SYSTEM_FAILURE_ROUTES)[number];
};
/** A refused same-origin check: request method, URL path (no query) and the Origin header's host. `none` means the
 * request had no Origin header and `invalid` that it could not be parsed. Never headers, cookies or tokens. */
export interface OriginDenialDiagnostic {
  httpMethod: (typeof HTTP_METHODS)[number];
  path?: string;
  originHost: string;
}
const ORIGIN_DENIAL_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/;
const ORIGIN_DENIAL_HOST = /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;

/** The bounded provider code of a Shopify HTTP status; undefined when it is not one. */
export function httpProviderCode(status: unknown): AdminProviderDiagnosticCode | undefined {
  if (!Number.isInteger(status) || (status as number) < 100 || (status as number) > 599) return undefined;
  if (status === 400) return 'HTTP_400';
  if (status === 401) return 'HTTP_401';
  if (status === 403) return 'HTTP_403';
  if (status === 429) return 'HTTP_429';
  return (status as number) >= 500 ? 'HTTP_5XX' : 'HTTP_OTHER';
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
export function authenticationDetails(input: RuntimeLogDetails) {
  if (
    !ADMIN_AUTH_STAGES.includes(input.authStage!) ||
    typeof input.correlationId !== 'string' ||
    !UUID.test(input.correlationId)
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
export function configRejectionDetails(input: RuntimeLogDetails) {
  if (
    !ADMIN_CONFIG_ACTIONS.includes(input.configAction!) ||
    typeof input.rejectionCode !== 'string' ||
    !REJECTION_CODE.test(input.rejectionCode)
  )
    throw new Error('Invalid configuration rejection diagnostic');
  return { configAction: input.configAction, rejectionCode: input.rejectionCode };
}
export function adminFailureDetails(input: RuntimeLogDetails) {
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
export function systemFailureDetails(input: RuntimeLogDetails) {
  const f = input.systemFailure;
  if (!f || !SYSTEM_FAILURE_ROUTES.includes(f.systemRoute) || !validUnexpectedError(f))
    throw new Error('Invalid system failure diagnostic');
  return { systemRoute: f.systemRoute, ...unexpectedErrorDetails(f) };
}
export function originDenialDetails(input: RuntimeLogDetails) {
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
