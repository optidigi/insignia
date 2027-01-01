import { ADMIN_PROVIDER_CODES } from './admin.js';
import {
  ERROR_SITE,
  isHttpErrorStatus,
  providerKinds,
  SHOPIFY_READ_KINDS,
  UUID,
  validErrorFunction,
} from './errors.js';
import type { RuntimeLogDetails } from './events.js';

/** RuntimeLogDetails types errorClass against this list, so no emitter can add a class the log would drop. */
export const RUNTIME_ERROR_CLASSES = [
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
  'ORDER_FILE_RELEASE_UNAVAILABLE',
  'ARTWORK_CLEANUP_UNAVAILABLE',
  'ARTWORK_CLEANUP_NEEDS_REVIEW',
  'MERCHANT_PREVIEW_CLEANUP_UNAVAILABLE',
  'BUYER_PAYLOAD_CLEANUP_UNAVAILABLE',
  'OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE',
  'SIGNING_KEY_DESTRUCTION_UNAVAILABLE',
  'WAITING_METHOD_PRICES_UNAVAILABLE',
  'ANALYTICS_DELETION_UNAVAILABLE',
  'VISITOR_DELETION_UNAVAILABLE',
  'DESIGNER_DAYS_UNAVAILABLE',
  'PRODUCT_PRESENCE_UNAVAILABLE',
  'LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE',
  'PUBLIC_CONFIG_DRIFT',
  'QueueRuntimeError',
  'UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE',
  'CUSTOMER_PRIVACY_CLEANUP_UNAVAILABLE',
  'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE',
  'SHOP_PRIVACY_FINALIZATION_UNAVAILABLE',
  'SHOP_PRIVACY_DEPENDENCY_PENDING',
  'ShopPrivacyAuthorityRequired',
  'UNINSTALL_ENROLLMENT_UNAVAILABLE',
  'ARTWORK_FILE_FAILED',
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

/** `<source>.<kind>` from fixed codes: never a provider message, URL, token or shop domain. */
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
    'refresh_terminal_invalid_refresh',
    'refresh_terminal_refused',
    'refresh_token_expired',
    'forced_refresh_rejected',
    'refresh_refused_fleet',
    'forced_refresh_rejected_fleet',
  ] as const),
  'uninstall_subscription.unavailable',
  ...providerKinds('purchase_state', ['not_found', 'conflict', 'invalid', 'locked', 'expired', 'not_ready'] as const),
  ...providerKinds('privacy_recovery', [
    'lock_unavailable',
    'canceled',
    'conflict',
    'data_invalid',
    'refused',
    'unexpected',
  ] as const),
  ...providerKinds('merchant_preview', [
    'INVALID_INPUT',
    'NOT_FOUND',
    'CONFLICT',
    'UNRESOLVED',
    'UNAVAILABLE',
  ] as const),
  ...providerKinds('product_fields', [
    'invalid_request',
    'credential_missing',
    'credential_inactive',
    'reauth_required',
    'unauthorized',
    'forbidden',
    'throttled',
    'not_dispatched',
    'network_or_timeout',
    'provider_unavailable',
    'graphql_error',
    'user_error',
    'provider_shape',
    'owner_mismatch',
  ] as const),
  ...SHOPIFY_READ_KINDS,
  'unexpected.error',
] as const;
export type WorkerFailureKind = (typeof WORKER_FAILURE_KINDS)[number];
const CREDENTIAL_STATES = ['active', 'refresh-in-progress', 'reauth-required', 'revoked', 'absent'] as const;
export const CREDENTIAL_UNPERSISTED_STAGES = ['claim_stale', 'store_failed'] as const;
export type CredentialUnpersistedStage = (typeof CREDENTIAL_UNPERSISTED_STAGES)[number];
export type CredentialStateDiagnostic = (typeof CREDENTIAL_STATES)[number];

export function unpersistedRefreshDetails(input: RuntimeLogDetails) {
  if (
    typeof input.shopId !== 'string' ||
    !UUID.test(input.shopId) ||
    !CREDENTIAL_UNPERSISTED_STAGES.includes(input.unpersistedStage as CredentialUnpersistedStage)
  )
    throw new Error('Invalid unpersisted refresh diagnostic');
  return { shopId: input.shopId, unpersistedStage: input.unpersistedStage };
}
export function schemaLedgerDetails(input: RuntimeLogDetails) {
  const ledger = input.schemaLedger;
  const versions = (value: unknown): value is readonly string[] =>
    Array.isArray(value) &&
    value.length <= 1000 &&
    value.every((version) => typeof version === 'string' && /^[0-9]{1,20}$/.test(version));
  if (!ledger || !versions(ledger.missingVersions) || !versions(ledger.unexpectedVersions))
    throw new Error('Invalid schema ledger diagnostic');
  return { missingVersions: [...ledger.missingVersions], unexpectedVersions: [...ledger.unexpectedVersions] };
}
/** Whitelist the complete event envelope; no merchant payload or error object enters Pino. */
export function safeDetails(input: RuntimeLogDetails): RuntimeLogDetails {
  const result: RuntimeLogDetails = {};
  for (const key of ['inboxId', 'shopId', 'jobId', 'assetId'] as const) {
    const value = input[key];
    if (typeof value === 'string' && UUID.test(value)) result[key] = value;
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
  if (validErrorFunction(input.errorFunction)) result.errorFunction = input.errorFunction;
  if (input.credentialState !== undefined && CREDENTIAL_STATES.includes(input.credentialState))
    result.credentialState = input.credentialState;
  if (typeof input.credentialAccessExpired === 'boolean')
    result.credentialAccessExpired = input.credentialAccessExpired;
  if (Number.isSafeInteger(input.count) && (input.count ?? -1) >= 0) result.count = input.count;
  if (typeof input.usageEvent === 'string' && /^[a-z_]{1,40}$/.test(input.usageEvent))
    result.usageEvent = input.usageEvent;
  if (Number.isInteger(input.attempt) && (input.attempt ?? -1) >= 0 && (input.attempt ?? 0) <= 1000)
    result.attempt = input.attempt;
  return result;
}
