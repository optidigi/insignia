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
import type {
  FunctionBlockingStage,
  PublicationAbandonmentOutcome,
  PublicationAbandonmentReason,
  PublicationDrainDiagnostic,
} from './publication.js';
import type { ArtworkTimingDiagnostic, ConfigTimingDiagnostic, PublicationTimingDiagnostic } from './request-timing.js';
import type {
  CredentialStateDiagnostic,
  CredentialUnpersistedStage,
  RuntimeErrorClass,
  WorkerFailureKind,
} from './worker.js';

/** Every event a process may log. Dashboards and alerts match these names. */
export const RUNTIME_EVENTS = [
  'admin_authentication',
  /** Info: a product configuration command was rejected (422) by one named validation rule. */
  'admin_config_rejected',
  /** Error: an admin API request failed unexpectedly (503); warn for a diagnosable 4xx. Names the route, error
   * class, own-code site, bounded provider code/kind, internal tenant id and the request's correlation id only. */
  'admin_request_failed',
  /** Error: a Shopify webhook or operator request failed unexpectedly (503); names the route, error class and own-code site only. */
  'system_request_failed',
  'artwork_request_timing',
  'buyer_request_failed',
  /** An expected 4xx outcome: buyer-actionable (info) or BUSY, transient and retryable (warn). */
  'buyer_request_rejected',
  'buyer_request_timing',
  /** Warn: some products of one batched storefront eligibility request could not be read and were left out of its
   * answer (the storefront treats them as unknown). Names the error class, own-code site and the two counts only;
   * never the shop or product ids. When every product fails the request fails instead (buyer_request_failed). */
  'buyer_eligibility_products_failed',
  /** Warn (#1305): Shopify gave no answer about a shop's subscription, so a shopper check used the last good one. Names
   * the internal shop id and installation generation only. */
  'buyer_last_subscription_used',
  'customer_artwork_notification',
  'worker_started',
  'worker_stopped',
  'worker_start_failed',
  /** Error: pg-boss reported a queue fault after start; /ready returns 503 while the fault is probed. */
  'worker_queue_fault',
  /** Info: a queue that pg-boss reported faulted passed its readiness probe again; /ready returns to 200. */
  'worker_queue_fault_recovered',
  /** Error: the queue stayed faulted past its recovery window; the worker stops and exits 1 so it is restarted. */
  'worker_queue_fault_exit',
  'webhook_enqueued',
  /** Info: a duplicate delivery found the webhook job failed and was acknowledged, because the purchase
   * recovery pass owns the order receipt (#903, #910). Names the inbox id only. */
  'webhook_receipt_handed_over',
  'webhook_process_ok',
  /** Info: the attempt left the delivery for a later attempt (not due, held or unverified); not processed. */
  'webhook_process_deferred',
  /** Warn while queue retries remain, error on the last attempt; `failureKind` names the cause. */
  'webhook_process_failed',
  'refresh_process_ok',
  'refresh_process_failed',
  'signing_key_destruction',
  'public_config_drift',
  'queue_job_rejected',
  /** Info: a held-row class that `queue_job_rejected` reported has no held rows left. */
  'queue_job_rejection_cleared',
  /** Warn: an active installation has no usable offline credential; it needs reauthorization, not a retry. */
  'lifecycle_credential_unavailable',
  /** Error: a shop's offline credential just became `reauth-required` (#790); once per transition. Names the
   * internal shop id, installation generation, failure kind and Shopify's HTTP status code only. */
  'offline_credential_reauth_required',
  /** Error: the fleet guard held a shop's terminal refresh refusal instead of clearing its credential, because
   * several shops were refused at once (#790); once per held refresh. Same fields as the reauth event. */
  'offline_credential_refresh_refused_fleet',
  /** Error: Shopify accepted a shop's refresh (retiring its stored refresh token) but the new pair was not stored
   * (#936), so the credential may next look refused (#790). Names the internal shop id and the stage only. */
  'offline_credential_refresh_unpersisted',
  /** Error: the web server could not bind its address; the process exits non-zero. */
  'web_listen_failed',
  /** #1161: web got its stop signal while publishes ran and waited for them: info when all finished, warn when the limit
   * or a second signal cut one off. Names how many ran and how long web waited only. A stop without one logs nothing. */
  'web_publications_drained',
  /** #466 abandoned publication hold: restored/finalized at info; flagged/ambiguous/conflict at warn. */
  'publication_abandonment',
  /** Info (#945): the presence sweep marked setups whose Shopify product was deleted; names the internal shop id,
   * installation generation and how many were marked only. */
  'product_presence',
  /** Info: fields an earlier installation left, or Shopify copied to a duplicate, were removed from products; names the
   * internal shop id, installation generation and how many products only. */
  'leftover_product_fields',
  /** Warn: products with finished Insignia fields but no record of a publication, left alone because the fields are too
   * new for a duplicate: a restored database, or Shopify dates a duplicate's fields later than expected. Same details. */
  'unrecorded_product_fields',
  /** Warn: a publish could not be prepared (Functions, release verification or signing); names the step only. */
  'publication_preparation_stopped',
  /** A new store's checkout Functions on the way to blockOnFailure (spec §6.2); names the stage only. */
  'store_functions_blocking',
  /** Info: one line per publish request, its total and its finite-stage timing spans. */
  'publication_request_timing',
  /** Info: one line per product configuration read, draft save or draft create, its total and its stage spans. */
  'config_request_timing',
  /** Warn: a write failed the same-origin check (403 Origin denied); names the method, path and Origin host only. */
  'request_origin_denied',
  /** Warn: the applied `schema_migrations` ledger differs from the migrations bundled in the image. */
  'schema_ledger_drift',
  /** Warn: the worker could not read `schema_migrations` (usually a missing grant), so drift is unchecked. */
  'schema_ledger_unavailable',
  /** Warn: Postgres ended one pooled connection (e.g. 57P01 while it restarts). pg has discarded that client and the
   * pool opens a new one on the next checkout, so the process keeps running (#920). Names the pool, error class and
   * code only; never the connection string or message. */
  'database_pool_client_error',
] as const;
export type RuntimeEvent = (typeof RUNTIME_EVENTS)[number];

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
  /** web_publications_drained only. */
  publicationDrain?: PublicationDrainDiagnostic;
  /** store_functions_blocking only, with the `correlationId` of the request that ran the check. */
  functionBlockingStage?: FunctionBlockingStage;
  /** request_origin_denied only. */
  originDenial?: OriginDenialDiagnostic;
  /** schema_ledger_drift only: dbmate migration versions (digits). */
  schemaLedger?: { missingVersions: readonly string[]; unexpectedVersions: readonly string[] };
}
