import {
  type CredentialReauthEvent,
  type CredentialRefusalHeldEvent,
  type CredentialUnpersistedEvent,
  type OfflineCredentialLifecyclePort,
  refreshExpiringOfflineCredentials,
} from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { httpProviderCode, type Observability, type TrackUsage, type WorkerFailureKind } from '@insignia/observability';
import type { ShopifyOfflineRefreshTransport } from '@insignia/shopify';
import type { HeldRowReporter } from './held-rows.js';
import type { PgBossRuntime, WorkerHandlers } from './runtime.js';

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

/** Never logs a token. The merchant's next admin session exchanges a new credential. */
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
 * Several shops were refused at once, so the credential is kept instead of becoming
 * `reauth-required`.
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
 * Shopify has retired the stored refresh token, so the credential may next look refused. Never
 * logs a token.
 */
export function credentialUnpersistedReporter(observability: Pick<Observability, 'logger'>) {
  return (event: CredentialUnpersistedEvent): void => {
    observability.logger.error('offline_credential_refresh_unpersisted', {
      shopId: event.shopId,
      unpersistedStage: event.stage,
    });
  };
}

export function createDurableWorkerHandlers(
  core: DurableCore,
  transport: ShopifyOfflineRefreshTransport,
  purchaseRunner?: { processInbox(inboxId: string): Promise<'deferred' | undefined> },
  onRefreshUnpersisted?: (event: CredentialUnpersistedEvent) => void,
  track?: TrackUsage,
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
        // Topic is routing only: the durable function rederives identities from the retained
        // authenticated raw body.
        const result = await core.customerPrivacy.processInbox(inboxId);
        // A successful queue attempt claims neither customer delivery nor physical object deletion.
        return result.kind === 'SHOP_ERASURE_BLOCKED' ? 'deferred' : undefined;
      }
      if (['orders/create', 'orders/paid', 'orders/updated', 'refunds/create'].includes(state.topic))
        return purchaseRunner ? purchaseRunner.processInbox(inboxId) : 'deferred';
      if (state.topic === 'products/delete') {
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
      if (result === 'deactivated' && track) {
        const shopId = (await core.webhooks.getById(inboxId).catch(() => null))?.shopId;
        if (shopId) track({ shopId }, 'store_uninstalled', {}, { once: inboxId });
      }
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
 * Type-only import: apps/web loads this file as source, so it must not import worker siblings at
 * runtime.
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

/** Recovery preserves receipts; it cannot supply uninstall authority. */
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

/**
 * A privacy capability failure must not suspend transport expiry, reconciliation or object
 * cleanup.
 */
export async function maintainCustomerPrivacy(core: DurableCore, queue: PgBossRuntime, held?: HeldRowReporter) {
  await core.customerPrivacy.cleanupInboxes(100);
  const status = await core.uninstallPrivacy.status();
  const blockedShopErasures = Math.max(status.activeGenerationHoldCount, status.unrecoveredBlockedReceiptCount);
  if (blockedShopErasures) queue.observability.metrics.queue('failure');
  reportHeld(held, queue.observability.logger, 'ShopPrivacyAuthorityRequired', blockedShopErasures);
}

/** Fixed SQLSTATE classes only; never the message. */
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

export async function recoverUninstallPrivacy(core: DurableCore) {
  await core.uninstallPrivacy.recoverPending(100);
  await core.uninstallLifecycle.coverGenericCleanup(100);
}

export async function maintainWebhookRetention(core: DurableCore, queue: PgBossRuntime, held?: HeldRowReporter) {
  const result = await core.webhooks.eraseExpiredPayloads(100);
  // An unresolved uninstall receipt reports once, as TransientPayloadExpiredUnresolved.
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
