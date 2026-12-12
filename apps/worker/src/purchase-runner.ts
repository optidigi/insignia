import { type PurchasePorts, reconcilePurchase, type VerifiedOrder } from '@insignia/application';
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
 * Order read failures that can recur on every read of the same order version, with the number of
 * consecutive window attempts (5 minutes apart) after which discovery skips the order:
 * - an unsupported shape or currency, a list beyond the reader's limits, or an order Shopify no
 *   longer returns: 3, since a single failure can still come from a broken response;
 * - a GraphQL error Shopify returns for this order on a 200 response: 12 (about an hour), since it
 *   is usually a passing Shopify-side failure.
 * Throttling, HTTP 5xx, credential failures and an order that changed mid-read are transient and
 * never skip an order.
 */
const DISCOVERY_SKIP_AFTER: ReadonlyMap<string, number> = new Map<PurchaseDiscoverySkip['failureKind'], number>([
  ['invalid_provider_shape', 3],
  ['incomplete_order', 3],
  ['order_unavailable', 3],
  ['provider_order_error', 12],
]);
/** Bounds the in-memory attempt counts; losing them (a restart) only delays a skip. */
const DISCOVERY_SKIP_TRACKED = 1000;
/** Skipped orders read again per pass. */
const DISCOVERY_SKIP_RETRIES = 5;

function deterministicOrderRead(error: unknown): PurchaseDiscoverySkip['failureKind'] | undefined {
  if (!(error instanceof Error) || error.name !== 'ShopifyOrderReadError' || !('kind' in error)) return undefined;
  const kind = String(error.kind);
  return DISCOVERY_SKIP_AFTER.has(kind) ? (kind as PurchaseDiscoverySkip['failureKind']) : undefined;
}
type Observation = Parameters<PurchasePorts['store']['reconcile']>[0];

/** Only a customized order without complete verified context can reach checkout admission. */
function mayNeedCheckoutAdmission(order: VerifiedOrder): boolean {
  return (
    order.lines.some((line) => line.attributes.some((attribute) => attribute.key.startsWith('_insignia_'))) &&
    !(order.contextVerified && order.country !== null && order.marketId !== null)
  );
}

/** Reads Shopify independently. A signed webhook supplies only a scoped lookup hint. */
export function createPurchaseRunner(input: {
  core: DurableCore;
  checkout?: PurchasePorts['checkout'];
  prepareRelease?(target: { shopId: string; installationGeneration: string; orderId: string }): Promise<void>;
  orders: {
    read(target: { shopId: string; installationGeneration: string; orderId: string }): Promise<VerifiedOrder>;
    changes?(target: ShopifyOrderChangesTarget): Promise<ShopifyOrderChangesPage>;
  };
  /** `failure` names the installation and keeps the cause, when one installation failed. */
  onError?: (
    errorClass:
      | 'PURCHASE_DISCOVERY_UNAVAILABLE'
      | 'PURCHASE_DISCOVERY_ORDER_SKIPPED'
      | 'PURCHASE_RECONCILIATION_UNAVAILABLE',
    failure?: WorkerTargetFailure,
  ) => void;
}) {
  // Receipt hints need exact 64-bit ids; a runtime that cannot read them must not start (or close receipts).
  if (!webhookIdParsingSupported()) throw new Error('PURCHASE_RUNNER_JSON_SOURCE_UNSUPPORTED');
  const offers: PurchasePorts['offers'] = { get: (target) => input.core.purchases.getOffer(target) };
  /**
   * Release evidence serves only checkout admission, so it is prepared only when binding reaches
   * admission. Other orders (ordinary ones, ones with verified context, an earlier installation's
   * orders) reconcile without it: a store without its checkout Functions (a reinstall before its
   * first publish) still completes its windows. An order that reaches admission fails closed without
   * evidence, and is observed again after collection, so admission keeps its fresh SELECT and
   * enforcement checks on an observation that follows collection.
   */
  async function reconcile(target: OrderTarget, store: PurchasePorts['store']) {
    const scoped = {
      shopId: target.shopId,
      installationGeneration: target.installationGeneration,
      orderId: target.orderId,
    };
    const order = await input.orders.read(scoped);
    const observed = { read: async () => order };
    const { checkout, prepareRelease } = input;
    if (!checkout || !prepareRelease || !mayNeedCheckoutAdmission(order))
      return reconcilePurchase(target, { checkout, orders: observed, offers, store });
    // A dry run on the same observation: nothing is admitted and nothing is stored.
    let reachesAdmission = false;
    let dryRun: Observation | undefined;
    await reconcilePurchase(target, {
      checkout: {
        async admit() {
          reachesAdmission = true;
          return null;
        },
      },
      orders: observed,
      offers,
      store: {
        async reconcile(observation) {
          dryRun = observation;
        },
      },
    });
    if (!reachesAdmission && dryRun) return store.reconcile(dryRun);
    await prepareRelease(scoped);
    return reconcilePurchase(target, { checkout, orders: input.orders, offers, store });
  }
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
  /** The current streak of one deterministic read failure kind per shop, generation, order and version. */
  const unreadable = new Map<string, { kind: PurchaseDiscoverySkip['failureKind']; attempts: number }>();
  const reconcileDiscovered = (target: OrderTarget) =>
    reconcile(target, { reconcile: (observation) => input.core.purchases.reconcile(observation) });
  /**
   * Reads and reconciles one discovered order. Returns the skip when this order version has now
   * failed deterministically on enough consecutive attempts that the window should pass it.
   */
  async function discoverOrder(
    target: OrderTarget,
    updatedAt: string,
  ): Promise<{ skip: PurchaseDiscoverySkip; error: unknown; key: string } | undefined> {
    const key = JSON.stringify([target.shopId, target.installationGeneration, target.orderId, updatedAt]);
    try {
      await reconcileDiscovered(target);
      unreadable.delete(key);
      return undefined;
    } catch (error) {
      const failureKind = deterministicOrderRead(error);
      const streak = unreadable.get(key);
      // Only consecutive failures of one kind count: each kind has its own threshold, so a change
      // of kind, like any transient failure, starts the count again.
      const attempts = streak?.kind === failureKind ? (streak?.attempts ?? 0) + 1 : 1;
      // Re-inserted below, so eviction drops the least recently failed order first.
      unreadable.delete(key);
      if (!failureKind) throw error;
      if (unreadable.size >= DISCOVERY_SKIP_TRACKED) {
        const [oldest] = unreadable.keys();
        if (oldest !== undefined) unreadable.delete(oldest);
      }
      // The count is kept until the skip is stored, in case a later order fails the window first.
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
          // An order that can never be read must not pin the window, which would hide every later
          // order of the shop. Each skip is stored with the window's completion as a reviewable
          // exception, read again later, and reported in the worker's error log.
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
                new WorkerTargetFailure(claim, error, 'Discovery skipped an unreadable order', true),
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
    /**
     * Reads skipped orders again, at most once an hour each, so an outage or a reader fix resolves
     * them without an operator. A read that still fails leaves the skip unresolved.
     */
    async retryDiscoverySkips(limit = DISCOVERY_SKIP_RETRIES) {
      if (!input.orders.changes) return 0;
      const due = await input.core.purchases.claimPurchaseDiscoverySkips(limit);
      let resolved = 0;
      for (const skip of due) {
        try {
          await reconcileDiscovered(skip);
          await input.core.purchases.resolvePurchaseDiscoverySkip(skip);
          resolved++;
        } catch (error) {
          // The skip stays unresolved; the log names the shop and the failure kind only.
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
