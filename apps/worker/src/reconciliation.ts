import type { createArtworkService } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import type { RuntimeErrorClass } from '@insignia/observability';
import { createWorkerFailureReporter } from './failure-detail.js';
import {
  maintainCustomerPrivacy,
  maintainWebhookRetention,
  recoverCustomerPrivacy,
  recoverPendingUninstalls,
  recoverUninstallPrivacy,
} from './handlers.js';
import { createHeldRowReporter } from './held-rows.js';
import type { PgBossRuntime } from './runtime.js';

export function createWorkerReconciliation(input: {
  core: DurableCore;
  queue: PgBossRuntime;
  artwork?: Pick<ReturnType<typeof createArtworkService>, 'cleanup'>;
  purchases?: {
    recover(): Promise<unknown>;
    discoverChanges(): Promise<unknown>;
    retryDiscoverySkips?(): Promise<unknown>;
  };
  /** Resolves with the store that was enrolled, if any. */
  lifecycle?: { runOnce(): Promise<{ shopId: string; installationGeneration: string } | undefined> };
  signingKeys?: { destroyExpired?(maximumRows?: number): Promise<number> };
  productPresence?: { runOnce(): Promise<unknown> };
  leftoverProductFields?: { runOnce(stopping?: () => boolean): Promise<unknown> };
  analyticsDeletion?: { runOnce(): Promise<void> };
  visitorDeletion?: { runOnce(): Promise<void> };
  designerDays?: { runOnce(): Promise<void> };
  clock?: () => Date;
}) {
  let stopped = false;
  const clock = input.clock ?? (() => new Date());
  const signingKeys = input.signingKeys ?? input.core.signingKeys;
  const held = createHeldRowReporter(() => clock().getTime());
  const reportFailure = createWorkerFailureReporter({
    core: input.core,
    logger: input.queue.observability.logger,
    now: () => clock().getTime(),
  });
  let signingKeysDestroyedDay: number | undefined;
  const destroyExpiredSigningKeys = async () => {
    const day = Math.floor(clock().getTime() / 86_400_000);
    if (signingKeysDestroyedDay === day || !signingKeys.destroyExpired) return;
    let count = 0;
    for (let batch = 0; batch < 50; batch += 1) {
      const destroyed = await signingKeys.destroyExpired(100);
      count += destroyed;
      if (destroyed < 100) break;
    }
    signingKeysDestroyedDay = day;
    try {
      input.queue.observability.logger.info('signing_key_destruction', { count });
    } catch {}
  };
  const pass = (operations: { errorClass: RuntimeErrorClass; run: () => unknown }[]) => {
    let active: Promise<void> | undefined;
    return () => {
      if (stopped) return active ?? Promise.resolve();
      if (active) return active;
      active = (async () => {
        for (const operation of operations) {
          if (stopped) break;
          try {
            await operation.run();
          } catch (error) {
            await reportFailure(operation.errorClass, error);
          }
        }
      })().finally(() => {
        active = undefined;
      });
      return active;
    };
  };
  const maintenance = pass([
    { errorClass: 'UNINSTALL_PRIVACY_RECOVERY_UNAVAILABLE', run: () => recoverUninstallPrivacy(input.core) },
    {
      errorClass: 'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE',
      run: () => recoverCustomerPrivacy(input.core, input.queue, held),
    },
    {
      errorClass: 'CUSTOMER_PRIVACY_CLEANUP_UNAVAILABLE',
      run: () => maintainCustomerPrivacy(input.core, input.queue, held),
    },
    {
      errorClass: 'WEBHOOK_RETENTION_UNAVAILABLE',
      run: () => maintainWebhookRetention(input.core, input.queue, held),
    },
    {
      errorClass: 'UNINSTALL_RECOVERY_UNAVAILABLE',
      run: () => recoverPendingUninstalls(input.core, input.queue, held),
    },
    { errorClass: 'PURCHASE_PAYLOAD_CLEANUP_UNAVAILABLE', run: () => input.core.purchases?.cleanupDue(100) },
    { errorClass: 'ORDER_FILE_RELEASE_UNAVAILABLE', run: () => input.core.purchases?.releaseEndedFiles(1000) },
    { errorClass: 'ARTWORK_CLEANUP_UNAVAILABLE', run: () => input.artwork?.cleanup(20) },
    {
      errorClass: 'BUYER_PAYLOAD_CLEANUP_UNAVAILABLE',
      run: () => input.core.buyers?.cleanupDue(100),
    },
    {
      errorClass: 'OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE',
      run: () => input.core.outbox.eraseExpiredPayloads(100),
    },
    {
      errorClass: 'SHOP_PRIVACY_FINALIZATION_UNAVAILABLE',
      run: async () => {
        const summary = await input.core.customerPrivacy.finalizePendingShops();
        if (summary.failed) throw new Error('Shop privacy finalization failed');
        held.report(
          input.queue.observability.logger,
          'SHOP_PRIVACY_DEPENDENCY_PENDING',
          summary.dependency_pending ?? 0,
        );
      },
    },
    {
      errorClass: 'UNINSTALL_ENROLLMENT_UNAVAILABLE',
      run: async () => {
        const enrolled = await input.lifecycle?.runOnce();
        if (enrolled) reportFailure.succeeded('UNINSTALL_ENROLLMENT_UNAVAILABLE', enrolled);
      },
    },
    { errorClass: 'SIGNING_KEY_DESTRUCTION_UNAVAILABLE', run: destroyExpiredSigningKeys },
    { errorClass: 'WAITING_METHOD_PRICES_UNAVAILABLE', run: () => input.core.livePrices?.settleDue(50) },
  ]);
  // Slow Shopify reads get their own pass, so private-data maintenance still runs every tick.
  const purchases = pass([
    { errorClass: 'PURCHASE_RECOVERY_UNAVAILABLE', run: () => input.purchases?.recover() },
    { errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE', run: () => input.purchases?.discoverChanges() },
    { errorClass: 'PURCHASE_DISCOVERY_UNAVAILABLE', run: () => input.purchases?.retryDiscoverySkips?.() },
  ]);
  // The sweeps over Shopify products get their own pass, so they never delay the maintenance above.
  const products = pass([
    {
      errorClass: 'LEFTOVER_PRODUCT_FIELDS_UNAVAILABLE',
      run: () => input.leftoverProductFields?.runOnce(() => stopped),
    },
    { errorClass: 'PRODUCT_PRESENCE_UNAVAILABLE', run: () => input.productPresence?.runOnce() },
  ]);
  // PostHog may be slow, so it holds up nothing else.
  const analytics = pass([
    { errorClass: 'DESIGNER_DAYS_UNAVAILABLE', run: () => input.designerDays?.runOnce() },
    { errorClass: 'ANALYTICS_DELETION_UNAVAILABLE', run: () => input.analyticsDeletion?.runOnce() },
    { errorClass: 'VISITOR_DELETION_UNAVAILABLE', run: () => input.visitorDeletion?.runOnce() },
  ]);
  const runOnce = () => {
    if (stopped) return Promise.resolve();
    const currentMaintenance = maintenance();
    const sweeping = input.productPresence || input.leftoverProductFields;
    const measuring = input.analyticsDeletion || input.visitorDeletion || input.designerDays;
    if (!input.purchases && !sweeping && !measuring) return currentMaintenance;
    const passes = [currentMaintenance];
    if (input.purchases) passes.push(purchases());
    if (sweeping) passes.push(products());
    if (measuring) passes.push(analytics());
    return Promise.all(passes).then(() => {});
  };
  return {
    runOnce,
    async stop() {
      stopped = true;
      await Promise.all([maintenance(), purchases(), products(), analytics()]);
    },
  };
}
