import type {
  AdminAuthenticationStage,
  AdminConfigAction,
  AdminFailureDiagnostic,
  AdminProviderDiagnosticCode,
  OriginDenialDiagnostic,
  SystemFailureDiagnostic,
} from './admin.js';
import type { BuyerFailureDiagnostic, BuyerTimingDiagnostic, EligibilityFailureDiagnostic } from './buyer.js';
import type { DatabasePoolErrorDiagnostic } from './database-pool.js';
import type { ErrorStore } from './errors.js';
import type { FunctionBlockingStage, PublicationDrainDiagnostic } from './publication.js';
import type { ArtworkTimingDiagnostic, ConfigTimingDiagnostic, PublicationTimingDiagnostic } from './request-timing.js';
import type {
  CredentialStateDiagnostic,
  CredentialUnpersistedStage,
  RuntimeErrorClass,
  WorkerFailureKind,
} from './worker.js';

/** Dashboards and alerts match these names. */
export const RUNTIME_EVENTS = [
  'admin_authentication',
  'admin_config_rejected',
  'admin_request_failed',
  'system_request_failed',
  'artwork_request_timing',
  'buyer_request_failed',
  /** Info when the buyer can act on it, warn for a retryable BUSY. */
  'buyer_request_rejected',
  'buyer_request_timing',
  /** When every product fails it is buyer_request_failed instead. Never shop or product ids. */
  'buyer_eligibility_products_failed',
  /** Shopify gave no answer about a subscription, so a shopper check used the last good one. */
  'buyer_last_subscription_used',
  'customer_artwork_notification',
  'worker_started',
  'worker_stopped',
  'worker_start_failed',
  /** /ready returns 503 while the fault is probed. */
  'worker_queue_fault',
  'worker_queue_fault_recovered',
  /** The worker exits 1 so that it is restarted. */
  'worker_queue_fault_exit',
  'webhook_enqueued',
  /** The purchase recovery pass owns the order receipt, so the duplicate delivery was acknowledged. */
  'webhook_receipt_handed_over',
  'webhook_process_ok',
  /** Not due, held or unverified: a later attempt processes it. */
  'webhook_process_deferred',
  /** Warn while queue retries remain, error on the last attempt. */
  'webhook_process_failed',
  'refresh_process_ok',
  'refresh_process_failed',
  'signing_key_destruction',
  'public_config_drift',
  'queue_job_rejected',
  /** A class of held rows that `queue_job_rejected` reported has none left. */
  'queue_job_rejection_cleared',
  /** Needs reauthorization, not a retry. */
  'lifecycle_credential_unavailable',
  /** Once per transition. */
  'offline_credential_reauth_required',
  /** Once per held refresh. */
  'offline_credential_refresh_refused_fleet',
  /** Shopify retired the stored refresh token but the new pair was not stored: it may next look refused. */
  'offline_credential_refresh_unpersisted',
  'web_listen_failed',
  /** Info when all publishes finished, warn when one was cut off. A stop without publishes logs nothing. */
  'web_publications_drained',
  'product_presence',
  'leftover_product_fields',
  /** Fields too new to be a duplicate's: a restored database, or Shopify dates them later than expected. */
  'unrecorded_product_fields',
  'publication_preparation_stopped',
  'store_functions_blocking',
  'publication_request_timing',
  'config_request_timing',
  'request_origin_denied',
  'schema_ledger_drift',
  /** Usually a missing grant. */
  'schema_ledger_unavailable',
  'database_pool_client_error',
  /** How often a usage event or a batch of them could not be sent. At most one line an hour. */
  'usage_events_failed',
  /** A page sent one of our events with something in it that we don't know. At most one line an hour for each event. */
  'usage_event_refused',
  /** One store's finished day: many shoppers opened the Designer without one design in the cart, or it didn't open. */
  'designer_day_stuck',
  /** PostHog knew fewer visitors than we asked it to delete. Normal for who left right after their yes. */
  'site_visitors_not_found',
  'store_plan_not_saved',
  'uninstall_reason_not_saved',
  /** Shopify's list has words that we don't know. They were kept as `other`. */
  'uninstall_reason_unknown',
  'development_store_not_saved',
] as const;
export type RuntimeEvent = (typeof RUNTIME_EVENTS)[number];

export interface RuntimeLogDetails {
  timing?: BuyerTimingDiagnostic;
  artworkTiming?: ArtworkTimingDiagnostic;
  publicationTiming?: PublicationTimingDiagnostic;
  configTiming?: ConfigTimingDiagnostic;
  buyerStage?: BuyerFailureDiagnostic['buyerStage'];
  proposalStage?: BuyerFailureDiagnostic['proposalStage'];
  refusalReason?: BuyerFailureDiagnostic['refusalReason'];
  providerKind?: BuyerFailureDiagnostic['providerKind'];
  storefrontMarketId?: string;
  authStage?: AdminAuthenticationStage;
  providerCode?: AdminProviderDiagnosticCode;
  durationMs?: number;
  failureStage?: AdminAuthenticationStage;
  adminRoute?: AdminFailureDiagnostic['adminRoute'];
  configAction?: AdminConfigAction;
  rejectionCode?: string;
  adminFailure?: AdminFailureDiagnostic;
  systemFailure?: SystemFailureDiagnostic;
  databasePoolError?: DatabasePoolErrorDiagnostic;
  eligibilityFailure?: EligibilityFailureDiagnostic;
  correlationId?: string;
  /** Never logged: only for the report of the error. */
  store?: ErrorStore | undefined;
  inboxId?: string;
  shopId?: string;
  jobId?: string;
  assetId?: string;
  topic?: string;
  queue?: string;
  attempt?: number;
  errorClass?: RuntimeErrorClass | BuyerFailureDiagnostic['errorClass'];
  count?: number;
  usageEvent?: string;
  installationGeneration?: string;
  failureKind?: WorkerFailureKind;
  httpStatus?: number;
  errorSite?: string;
  errorFunction?: string;
  credentialVersion?: string;
  credentialState?: CredentialStateDiagnostic;
  credentialAccessExpired?: boolean;
  unpersistedStage?: CredentialUnpersistedStage;
  preparationStage?: string;
  publicationDrain?: PublicationDrainDiagnostic;
  functionBlockingStage?: FunctionBlockingStage;
  originDenial?: OriginDenialDiagnostic;
  schemaLedger?: { missingVersions: readonly string[]; unexpectedVersions: readonly string[] };
}
