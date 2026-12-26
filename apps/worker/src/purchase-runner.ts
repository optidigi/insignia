import { type PurchasePorts, reconcilePurchase, StoreReleaseError, type VerifiedOrder } from '@insignia/application';
import {
  assertPurchaseDiscoveryBudget,
  type DurableCore,
  PURCHASE_RECEIPT_ATTEMPTS,
  type PurchaseDiscoverySkip,
  webhookIdParsingSupported,
} from '@insignia/database';
import type { ShopifyOrderChangesPage, ShopifyOrderChangesTarget } from '@insignia/shopify';
import { PurchaseReceiptFailure, WorkerTargetFailure } from './failure-detail.js';

type OrderTarget = { shopId: string; installationGeneration: string; orderId: string };

/**
 * A single unsupported or missing order can come from a broken response; a GraphQL error is
 * usually passing, so it gets about an hour.
 */
const DISCOVERY_SKIP_AFTER: ReadonlyMap<string, number> = new Map<PurchaseDiscoverySkip['failureKind'], number>([
  ['invalid_provider_shape', 3],
  ['incomplete_order', 3],
  ['order_unavailable', 3],
  ['provider_order_error', 12],
]);
/** Losing the counts on restart only delays a skip. */
const DISCOVERY_SKIP_TRACKED = 1000;
const DISCOVERY_SKIP_RETRIES = 5;

function deterministicOrderRead(error: unknown): PurchaseDiscoverySkip['failureKind'] | undefined {
  if (!(error instanceof Error) || error.name !== 'ShopifyOrderReadError' || !('kind' in error)) return undefined;
  const kind = String(error.kind);
  return DISCOVERY_SKIP_AFTER.has(kind) ? (kind as PurchaseDiscoverySkip['failureKind']) : undefined;
}

export function createPurchaseRunner(input: {
  core: DurableCore;
  checkout?: PurchasePorts['checkout'];
  orders: {
    read(target: { shopId: string; installationGeneration: string; orderId: string }): Promise<VerifiedOrder>;
    changes?(target: ShopifyOrderChangesTarget): Promise<ShopifyOrderChangesPage>;
  };
  onError?: (
    errorClass:
      | 'PURCHASE_DISCOVERY_UNAVAILABLE'
      | 'PURCHASE_DISCOVERY_ORDER_SKIPPED'
      | 'PURCHASE_RECONCILIATION_UNAVAILABLE',
    failure?: WorkerTargetFailure,
  ) => void;
}) {
  // Without exact 64-bit ids, receipts could be closed wrongly.
  if (!webhookIdParsingSupported()) throw new Error('PURCHASE_RUNNER_JSON_SOURCE_UNSUPPORTED');
  const offers: PurchasePorts['offers'] = { get: (target) => input.core.purchases.getOffer(target) };
  const matches: PurchasePorts['matches'] = { get: (target) => input.core.purchases.getMatchEvidence(target) };
  const reconcile = (target: OrderTarget, store: PurchasePorts['store'], checkout = input.checkout) =>
    reconcilePurchase(target, { checkout, orders: input.orders, offers, matches, store });
  async function processInbox(inboxId: string) {
    const hint = await input.core.purchases.claimPurchaseReconciliationHint(inboxId);
    if (!hint) return 'deferred' as const;
    try {
      await reconcile(hint, {
        reconcile: (observation) =>
          input.core.purchases.reconcile({ ...observation, inboxId, claimToken: hint.claimToken }),
      });
    } catch (error) {
      await input.core.purchases.failPurchaseReconciliation({
        inboxId,
        claimToken: hint.claimToken,
        failureClass: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
      });
      const final = hint.attempts >= PURCHASE_RECEIPT_ATTEMPTS;
      throw new PurchaseReceiptFailure(hint, error, 'PURCHASE_RECONCILIATION_UNAVAILABLE', final);
    }
  }
  const unreadable = new Map<string, { kind: PurchaseDiscoverySkip['failureKind']; attempts: number }>();
  /** Returns why the store check refused an order, which is then recorded without a match and tried again. */
  async function reconcileDiscovered(target: OrderTarget): Promise<StoreReleaseError | undefined> {
    const { checkout } = input;
    let refusal: StoreReleaseError | undefined;
    await reconcile(
      target,
      { reconcile: (observation) => input.core.purchases.reconcile(observation) },
      checkout && {
        admit: (request) =>
          checkout.admit(request).catch((error: unknown) => {
            if (error instanceof StoreReleaseError) refusal = error;
            throw error;
          }),
      },
    );
    return refusal;
  }
  async function discoverOrder(
    target: OrderTarget,
    updatedAt: string,
  ): Promise<{ skip: PurchaseDiscoverySkip; error: unknown; key: string } | undefined> {
    const key = JSON.stringify([target.shopId, target.installationGeneration, target.orderId, updatedAt]);
    try {
      const refusal = await reconcileDiscovered(target);
      unreadable.delete(key);
      return (
        refusal && {
          skip: { orderId: target.orderId, updatedAt, failureKind: 'store_mismatch' },
          error: refusal,
          key,
        }
      );
    } catch (error) {
      const failureKind = deterministicOrderRead(error);
      const streak = unreadable.get(key);
      // A change of failure kind, like a transient failure, restarts the count.
      const attempts = streak?.kind === failureKind ? (streak?.attempts ?? 0) + 1 : 1;
      // Re-inserted below, so eviction drops the least recently failed order first.
      unreadable.delete(key);
      if (!failureKind) throw error;
      if (unreadable.size >= DISCOVERY_SKIP_TRACKED) {
        const [oldest] = unreadable.keys();
        if (oldest !== undefined) unreadable.delete(oldest);
      }
      // Kept until the skip is stored, in case a later order fails the window first.
      unreadable.set(key, { kind: failureKind, attempts });
      if (attempts >= (DISCOVERY_SKIP_AFTER.get(failureKind) ?? Number.POSITIVE_INFINITY))
        return { skip: { orderId: target.orderId, updatedAt, failureKind }, error, key };
      throw error;
    }
  }
  return {
    processInbox,
    async discoverChanges(limit = 5) {
      if (!input.orders.changes) return 0;
      assertPurchaseDiscoveryBudget(limit);
      const visitedShops: string[] = [];
      let processed = 0;
      while (visitedShops.length < limit) {
        const [claim] = await input.core.purchases.claimPurchaseDiscovery(1, visitedShops);
        if (!claim) break;
        visitedShops.push(claim.shopId);
        try {
          const page = await input.orders.changes(claim);
          if (
            page.shopId !== claim.shopId ||
            page.installationGeneration !== claim.installationGeneration ||
            page.since !== claim.since ||
            page.until !== claim.until ||
            page.orders.length > 20
          )
            throw new Error('INVALID_DISCOVERY_PAGE');
          const skipped: { skip: PurchaseDiscoverySkip; error: unknown; key: string }[] = [];
          for (const order of page.orders) {
            const outcome = await discoverOrder({ ...claim, orderId: order.orderId }, order.updatedAt);
            if (outcome) skipped.push(outcome);
          }
          // An order that can't be read or matched must not pin the window and hide every later order.
          await input.core.purchases.completePurchaseDiscovery({
            ...claim,
            nextCursor: page.nextCursor,
            skipped: skipped.map((x) => x.skip),
          });
          processed += page.orders.length - skipped.length;
          for (const { error, key } of skipped) {
            unreadable.delete(key);
            try {
              input.onError?.(
                'PURCHASE_DISCOVERY_ORDER_SKIPPED',
                new WorkerTargetFailure(claim, error, 'Discovery skipped an order', true),
              );
            } catch {}
          }
        } catch (error) {
          await input.core.purchases.failPurchaseDiscovery(claim);
          try {
            input.onError?.('PURCHASE_DISCOVERY_UNAVAILABLE', new WorkerTargetFailure(claim, error));
          } catch {}
        }
      }
      return processed;
    },
    async retryDiscoverySkips(limit = DISCOVERY_SKIP_RETRIES) {
      if (!input.orders.changes) return 0;
      const due = await input.core.purchases.claimPurchaseDiscoverySkips(limit);
      let resolved = 0;
      for (const skip of due) {
        try {
          if (await reconcileDiscovered(skip)) continue;
          await input.core.purchases.resolvePurchaseDiscoverySkip(skip);
          resolved++;
        } catch (error) {
          try {
            input.onError?.(
              'PURCHASE_DISCOVERY_UNAVAILABLE',
              new WorkerTargetFailure(skip, error, 'Discovery skip retry failed'),
            );
          } catch {}
        }
      }
      return resolved;
    },
    async recover(limit = 20) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('INVALID_PURCHASE_RECOVERY_LIMIT');
      const hints = await input.core.purchases.selectPurchaseRecoveryHints(limit);
      let processed = 0;
      for (const hint of hints) {
        try {
          if ((await processInbox(hint.inboxId)) !== 'deferred') processed++;
        } catch (error) {
          try {
            input.onError?.(
              'PURCHASE_RECONCILIATION_UNAVAILABLE',
              error instanceof WorkerTargetFailure ? error : undefined,
            );
          } catch {}
        }
      }
      return processed;
    },
  };
}
