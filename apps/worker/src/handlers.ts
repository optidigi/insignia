import {
  type CredentialReauthEvent,
  type CredentialRefusalHeldEvent,
  type CredentialUnpersistedEvent,
  type OfflineCredentialLifecyclePort,
  refreshExpiringOfflineCredentials,
} from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { httpProviderCode, type Observability, type WorkerFailureKind } from '@insignia/observability';
import type { ShopifyOfflineRefreshTransport } from '@insignia/shopify';
import type { HeldRowReporter } from './held-rows.js';
import type { PgBossRuntime, WorkerHandlers } from './runtime.js';

/** Maps the opaque durable facade to the application refresh port. */
export function credentialLifecycle(core: DurableCore): OfflineCredentialLifecyclePort {
  return {
    async install(input) {
      await core.credentials.install({ ...input, pair: input.pair });
    },
    acquire: (input) => core.credentials.acquire(input),
    replaceClaim: (input) => core.credentials.replaceClaim(input),
    async releaseClaim(input) {
      await core.credentials.releaseClaim(input);
    },
    async markReauthRequired(input) {
      return (await core.credentials.markReauthRequired(input)) ? 'marked' : 'stale';
    },
    markRefusedReauthRequired: (input) => core.credentials.markRefusedReauthRequired(input),
    markAccessRejected: (input) => core.credentials.markAccessRejected(input),
  };
}

/**
 * One error line and one `reauth_required` refresh count each time a shop's offline credential becomes
 * `reauth-required` (#790): the internal shop id, installation generation, failure kind and Shopify's HTTP
 * status code only, never a token. The merchant's next admin session exchanges a new credential.
 */
export function credentialReauthReporter(observability: Pick<Observability, 'logger' | 'metrics'>) {
  return (event: CredentialReauthEvent): void => {
    const providerCode = httpProviderCode(event.providerStatus);
    observability.logger.error('offline_credential_reauth_required', {
      shopId: event.shopId,
      installationGeneration: event.installationGeneration,
      failureKind: `credential.${event.failure}`,
      ...(providerCode ? { providerCode } : {}),
    });
    observability.metrics.refresh('reauth_required');
  };
}

/**
 * One error line each time the fleet guard holds a shop's terminal refresh refusal (#790): several shops were
 * refused at once, so the credential is kept and refreshes again later instead of becoming `reauth-required`
 * (and the next admin session can still exchange it).
 * The internal shop id, installation generation, failure kind and Shopify's HTTP status code only.
 */
export function credentialRefusalHeldReporter(observability: Pick<Observability, 'logger' | 'metrics'>) {
  return (event: CredentialRefusalHeldEvent): void => {
    const providerCode = httpProviderCode(event.providerStatus);
    observability.logger.error('offline_credential_refresh_refused_fleet', {
      shopId: event.shopId,
      installationGeneration: event.installationGeneration,
      failureKind: `credential.${event.failure}`,
      ...(providerCode ? { providerCode } : {}),
    });
    observability.metrics.refresh('transient');
  };
}

/**
 * One error line each time Shopify accepted a shop's refresh but its new pair was not stored (#936): Shopify has
 * retired the stored refresh token, so the credential may next look refused (#790). The internal shop id and the
 * stage only, never a token.
 */
export function credentialUnpersistedReporter(observability: Pick<Observability, 'logger'>) {
  return (event: CredentialUnpersistedEvent): void => {
    observability.logger.error('offline_credential_refresh_unpersisted', {
      shopId: event.shopId,
      unpersistedStage: event.stage,
    });
  };
}

/** Known order topics use the explicitly supplied independent reader; uninstall authority and credential refresh retain their existing contracts. */
export function createDurableWorkerHandlers(
  core: DurableCore,
  transport: ShopifyOfflineRefreshTransport,
  purchaseRunner?: { processInbox(inboxId: string): Promise<'deferred' | undefined> },
  onRefreshUnpersisted?: (event: CredentialUnpersistedEvent) => void,
): WorkerHandlers {
  const credentials = credentialLifecycle(core);
  return {
    async processInbox(inboxId) {
      const state = await core.webhooks.getById(inboxId);
      if (!state) throw new Error('Shopify inbox identity is absent');
      if (state.resolution === 'expired') return 'expired';
      if (state.resolution === 'exhausted') return 'exhausted';
      if (state.state === 'processed') return;
      if (
        state.topic === 'customers/data_request' ||
        state.topic === 'customers/redact' ||
        state.topic === 'shop/redact'
      ) {
        // Topic is routing only. The durable function rederives the operation,
        // shop and order identities from the retained authenticated raw body.
        const result = await core.customerPrivacy.processInbox(inboxId);
        // Both paths have durable handoffs: erasure to isolated cleanup, data
        // requests to authenticated merchant export. Neither claims customer
        // delivery or physical object deletion from a successful queue attempt.
        return result.kind === 'SHOP_ERASURE_BLOCKED' ? 'deferred' : undefined;
      }
      if (['orders/create', 'orders/paid', 'orders/updated', 'refunds/create'].includes(state.topic))
        return purchaseRunner ? purchaseRunner.processInbox(inboxId) : 'deferred';
      if (state.topic === 'products/delete') {
        // #945: every retained receipt ends processed; only one for the current installation marks a setup.
        const outcome = await core.productPresence.processDeleteInbox(inboxId);
        if (outcome === 'not_found') throw new Error('Shopify inbox identity is absent');
        if (outcome === 'expired' || outcome === 'exhausted') return outcome;
        return;
      }
      if (state.topic !== 'app/uninstalled') return 'deferred';
      const result = await core.webhooks.processUninstall(inboxId);
      if (result === 'unresolved' || result === 'not_found') throw new Error('Uninstall delivery cannot yet resolve');
      if (result === 'unverified' || result === 'unqualified') return 'deferred';
      if (result === 'expired') return 'expired';
      if (result === 'exhausted') return 'exhausted';
    },
    async refreshCredential(shopId, installationGeneration) {
      const result = await refreshExpiringOfflineCredentials(
        credentials,
        transport,
        {
          shopId,
          installationGeneration: String(installationGeneration),
          minimumRemainingMs: 60_000,
          claimLeaseMs: 30_000,
        },
        undefined,
        { onUnpersisted: onRefreshUnpersisted },
      );
      if (result.kind === 'busy' || result.kind === 'retryable') return 'contention';
      if (result.kind === 'blocked') throw new Error(`Credential refresh blocked: ${result.failure}`);
      if (result.kind === 'reauth_required') return 'reauth_required';
      return 'success';
    },
  };
}

/**
 * Without the reconciliation loop's shared reporter (direct calls), every non-zero pass logs as before.
 * Type-only import: apps/web loads this file as source, so it must not import worker siblings at runtime.
 */
function reportHeld(
  held: HeldRowReporter | undefined,
  logger: PgBossRuntime['observability']['logger'],
  errorClass: Parameters<HeldRowReporter['report']>[1],
  count: number,
) {
  if (held) held.report(logger, errorClass, count);
  else if (count) logger.error('queue_job_rejected', { errorClass, count });
}

/** Bounded queue handoff recovery preserves receipts; it cannot supply uninstall authority. */
export async function recoverPendingUninstalls(
  core: DurableCore,
  queue: PgBossRuntime,
  held?: HeldRowReporter,
): Promise<number> {
  const ids = await core.webhooks.selectUninstallRecoveryIds(100);
  let confirmed = 0,
    unresolved = 0;
  for (const id of ids) {
    try {
      await queue.ensureWebhookEnqueued(id);
      confirmed++;
    } catch {
      unresolved++;
      queue.observability.metrics.queue('failure');
    }
  }
  reportHeld(held, queue.observability.logger, 'UninstallRecoveryUnresolved', unresolved);
  return confirmed;
}

/** Separate failure boundary: privacy capability failure cannot suspend ordinary
 * transport expiration, economic reconciliation or isolated object cleanup. */
export async function maintainCustomerPrivacy(core: DurableCore, queue: PgBossRuntime, held?: HeldRowReporter) {
  await core.customerPrivacy.cleanupInboxes(100);
  const status = await core.uninstallPrivacy.status();
  const blockedShopErasures = Math.max(status.activeGenerationHoldCount, status.unrecoveredBlockedReceiptCount);
  if (blockedShopErasures) queue.observability.metrics.queue('failure');
  reportHeld(held, queue.observability.logger, 'ShopPrivacyAuthorityRequired', blockedShopErasures);
}

/** Fixed SQLSTATE classes only; never the message. Lock waits, cancellations, deadlocks and
 * serialization failures are transient. */
function privacyRecoveryFailure(error: unknown): { kind: WorkerFailureKind; transient: boolean } {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === '55P03') return { kind: 'privacy_recovery.lock_unavailable', transient: true };
  if (code === '57014') return { kind: 'privacy_recovery.canceled', transient: true };
  if (code === '40P01' || code === '40001') return { kind: 'privacy_recovery.conflict', transient: true };
  if (typeof code === 'string' && code.startsWith('22'))
    return { kind: 'privacy_recovery.data_invalid', transient: false };
  if (code === 'P0001' || (typeof code === 'string' && code.startsWith('23')))
    return { kind: 'privacy_recovery.refused', transient: false };
  return { kind: 'privacy_recovery.unexpected', transient: false };
}

/** #863: a privacy receipt whose queue job is exhausted is re-run here until staged. Each failed
 * receipt logs its inbox id and SQLSTATE class. Receipts still unprocessed an hour after receipt are
 * a PrivacyReceiptUnprocessed held-row count while their bytes are retained, before they would
 * reach PrivacyRetentionBlocked. */
export async function recoverCustomerPrivacy(
  core: DurableCore,
  queue: PgBossRuntime,
  held?: HeldRowReporter,
): Promise<{ recovered: number; failed: number; overdue: number }> {
  const { recovered, failed, overdue, failures } = await core.customerPrivacy.recoverPending(100);
  const logger = queue.observability.logger;
  for (const failure of failures) {
    const { kind, transient } = privacyRecoveryFailure(failure.error);
    try {
      logger[transient ? 'warn' : 'error']('queue_job_rejected', {
        errorClass: 'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE',
        inboxId: failure.inboxId,
        failureKind: kind,
      });
    } catch {}
  }
  if (failed || overdue) queue.observability.metrics.queue('failure');
  reportHeld(held, logger, 'PrivacyReceiptUnprocessed', overdue);
  return { recovered, failed, overdue };
}

/** Independent from unrelated transport expiry failures. */
export async function recoverUninstallPrivacy(core: DurableCore) {
  await core.uninstallPrivacy.recoverPending(100);
  await core.uninstallLifecycle.coverGenericCleanup(100);
}

/** Source-owned bounded transient cleanup, not privacy request fulfillment. */
export async function maintainWebhookRetention(core: DurableCore, queue: PgBossRuntime, held?: HeldRowReporter) {
  const result = await core.webhooks.eraseExpiredPayloads(100);
  // Each class counts unresolved receipts only; an unresolved uninstall receipt reports once, as
  // TransientPayloadExpiredUnresolved.
  for (const [category, count] of [
    ['TransientPayloadExpiredUnresolved', result.unresolvedExpiredCount],
    ['PrivacyRetentionBlocked', result.blockedPrivacyCount],
    ['UnknownPayloadRetentionBlocked', result.blockedUnknownCount],
    ['UnsupportedPayloadRetentionBlocked', result.blockedUnsupportedCount],
  ] as const) {
    if (count) queue.observability.metrics.queue('failure');
    reportHeld(held, queue.observability.logger, category, count);
  }
  const cleanedIds = await core.webhooks.cleanupExpiredQueueJobs(100, (id) => queue.removeExpiredWebhookJob(id));
  return { ...result, cleanedIds };
}
