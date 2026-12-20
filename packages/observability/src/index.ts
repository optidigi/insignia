import type { Writable } from 'node:stream';
import { Counter, Gauge, Registry } from '@prometheus-io/client';
import pino from 'pino';
import {
  adminFailureDetails,
  authenticationDetails,
  configRejectionDetails,
  originDenialDetails,
  systemFailureDetails,
} from './admin.js';
import { buyerFailureDetails, buyerTimingDetails, eligibilityFailureDetails } from './buyer.js';
import { databasePoolErrorDetails } from './database-pool.js';
import { RUNTIME_EVENTS, type RuntimeEvent, type RuntimeLogDetails } from './events.js';
import {
  abandonmentDetails,
  drainDetails,
  functionBlockingDetails,
  PUBLICATION_ABANDONMENT_OUTCOMES,
  type PublicationAbandonmentOutcome,
  preparationStoppedDetails,
} from './publication.js';
import { artworkTimingDetails, configTimingDetails, publicationTimingDetails } from './request-timing.js';
import { safeDetails, schemaLedgerDetails, unpersistedRefreshDetails } from './worker.js';

export {
  ADMIN_FAILURE_ROUTES,
  type AdminAuthenticationStage,
  type AdminConfigAction,
  type AdminFailureDiagnostic,
  type AdminProviderDiagnosticCode,
  describeAdminFailureCause,
  httpProviderCode,
  type OriginDenialDiagnostic,
  SYSTEM_FAILURE_ROUTES,
  type SystemFailureDiagnostic,
} from './admin.js';
export {
  BUYER_MARKET_AVAILABILITY_OUTCOMES,
  BUYER_PROPOSAL_FAILURE_STAGES,
  BUYER_PROVIDER_KINDS,
  type BuyerFailureDiagnostic,
  type BuyerMarketDiagnostic,
  type BuyerProviderKind,
  type BuyerTimingDiagnostic,
  type BuyerTimingSpan,
  type EligibilityFailureDiagnostic,
  MARKET_REFUSAL_REASONS,
  STOREFRONT_TOKEN_OUTCOMES,
} from './buyer.js';
export { DATABASE_POOLS, type DatabasePoolErrorDiagnostic, databasePoolErrorReporter } from './database-pool.js';
export { describeUnexpectedError, type UnexpectedErrorDiagnostic } from './errors.js';
export type { RuntimeEvent, RuntimeLogDetails } from './events.js';
export {
  FUNCTION_BLOCKING_STAGES,
  type FunctionBlockingStage,
  PUBLICATION_ABANDONMENT_OUTCOMES,
  type PublicationAbandonmentOutcome,
  type PublicationAbandonmentReason,
} from './publication.js';
export {
  ARTWORK_REQUEST_FAILURES,
  type ArtworkTimingDiagnostic,
  CONFIG_TIMING_OPERATIONS,
  CONFIG_TIMING_OUTCOMES,
  CONFIG_TIMING_STAGES,
  type ConfigTimingDiagnostic,
  type ConfigTimingStage,
  PUBLICATION_CALL_KINDS,
  PUBLICATION_TIMING_OUTCOMES,
  PUBLICATION_TIMING_STAGES,
  type PublicationCallKind,
  type PublicationCallSummary,
  type PublicationTimingDiagnostic,
  type PublicationTimingStage,
} from './request-timing.js';
export {
  CREDENTIAL_UNPERSISTED_STAGES,
  type CredentialStateDiagnostic,
  type CredentialUnpersistedStage,
  type RuntimeErrorClass,
  WORKER_FAILURE_KINDS,
  type WorkerFailureKind,
} from './worker.js';

const EVENTS: ReadonlySet<string> = new Set(RUNTIME_EVENTS);

function eventDetails(event: RuntimeEvent, input: RuntimeLogDetails) {
  if (event === 'artwork_request_timing') return artworkTimingDetails(input.artworkTiming);
  if (event === 'publication_request_timing') return publicationTimingDetails(input.publicationTiming);
  if (event === 'config_request_timing') return configTimingDetails(input.configTiming);
  if (event === 'buyer_request_timing') return buyerTimingDetails(input);
  if (event === 'buyer_request_failed' || event === 'buyer_request_rejected') return buyerFailureDetails(input);
  if (event === 'admin_config_rejected') return configRejectionDetails(input);
  if (event === 'admin_request_failed') return adminFailureDetails(input);
  if (event === 'system_request_failed') return systemFailureDetails(input);
  if (event === 'buyer_eligibility_products_failed') return eligibilityFailureDetails(input);
  if (event === 'database_pool_client_error') return databasePoolErrorDetails(input);
  if (event === 'offline_credential_refresh_unpersisted') return unpersistedRefreshDetails(input);
  if (event === 'request_origin_denied') return originDenialDetails(input);
  if (event === 'schema_ledger_drift') return schemaLedgerDetails(input);
  if (event === 'store_functions_blocking') return functionBlockingDetails(input);
  if (event === 'publication_preparation_stopped') return preparationStoppedDetails(input);
  if (event === 'publication_abandonment') return abandonmentDetails(input);
  if (event === 'web_publications_drained') return drainDetails(input);
  if (event === 'admin_authentication') return authenticationDetails(input);
  return safeDetails(input);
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
  /** Resolves once the line just logged is written; call it right after logging. pino's own flush does not wait for its
   * unbuffered default stream. It never resolves when the output is broken or blocked, so the caller sets a limit. */
  const written = () => {
    const { [pino.symbols.streamSym]: stream } = rawLogger as unknown as { [pino.symbols.streamSym]: Writable };
    return new Promise<void>((resolve) => stream.once('drain', resolve));
  };
  return { logger, metrics, registry, written };
}

export type Observability = ReturnType<typeof createObservability>;
