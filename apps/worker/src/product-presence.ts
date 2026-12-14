import type { DurableCore } from '@insignia/database';
import type { Observability } from '@insignia/observability';
import { createCatalogReader, createCatalogTransport } from '@insignia/shopify';
import { credentialFailure, WorkerTargetFailure } from './failure-detail.js';

type Target = { shopId: string; installationGeneration: string };
type OfflineCredential =
  | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
  | Parameters<typeof credentialFailure>[0];

/** Rest between passes that found less than a full pass of due setups. */
const REST_MS = 5 * 60_000;
/** A shop whose read failed is left alone this long, so it cannot hold the pass. */
const SHOP_BACKOFF_MS = 60 * 60_000;
const SHOPS_PER_PASS = 5;
const PRODUCTS_PER_SHOP = 100;

/**
 * #945: the worker's product presence sweep, a pass of the reconciliation loop.
 * `INSIGNIA_PRODUCT_PRESENCE_SWEEP=on|off` (default on); any other value fails at startup.
 *
 * Each pass takes up to 5 shops (current active installation, credential not reauth-required) with up to 100
 * setups each that were never checked or not for 7 days, and asks Shopify once per shop which of those products
 * still exist: an ordinary read-only Admin query with the shop's offline token. A batch is applied only when the
 * answer has no GraphQL errors and names the tenant's shop: a null node marks the setup as deleted in Shopify, a
 * product node records the check. Any failure writes nothing, is reported for the installation, and leaves that
 * shop for an hour. A 401 is such a failure: the sweep forces no credential refresh and tries the shop again after
 * the hour.
 */
export function createWorkerProductPresence(input: {
  core: Pick<DurableCore, 'productPresence'>;
  env: Record<string, string | undefined>;
  /** Shop offline token, acquired outside every database lock; used for this one read-only query. */
  credentials: { acquire(scope: Target): Promise<OfflineCredential> };
  /** One failed shop read; the reconciliation's failure reporter logs it. Must not throw. */
  onFailure?: (failure: WorkerTargetFailure) => void;
  observability?: Pick<Observability, 'logger'>;
  fetchImpl?: typeof fetch;
  clock?: () => number;
}) {
  const mode = input.env.INSIGNIA_PRODUCT_PRESENCE_SWEEP ?? 'on';
  if (mode !== 'on' && mode !== 'off') throw new Error('INSIGNIA_PRODUCT_PRESENCE_SWEEP must be on or off');
  if (mode === 'off') return undefined;
  const clock = input.clock ?? Date.now;
  const backoff = new Map<string, number>();
  let restUntil = 0;
  return {
    async runOnce(): Promise<{ shops: number; marked: number; checked: number; failed: number }> {
      const summary = { shops: 0, marked: 0, checked: 0, failed: 0 };
      const now = clock();
      if (now < restUntil) return summary;
      for (const [shopId, until] of backoff) if (until <= now) backoff.delete(shopId);
      // A failed selection (a database fault, a missing migration) rests the sweep too, so the reconciliation
      // loop reports it once per rest instead of on every 30-second tick.
      restUntil = now + REST_MS;
      const batches = await input.core.productPresence.selectDue({
        shops: SHOPS_PER_PASS,
        products: PRODUCTS_PER_SHOP,
        excludeShopIds: [...backoff.keys()],
      });
      // A full pass may leave more due work for the next tick; otherwise the sweep rests.
      const full =
        batches.length === SHOPS_PER_PASS || batches.some((batch) => batch.productIds.length === PRODUCTS_PER_SHOP);
      if (full) restUntil = 0;
      for (const batch of batches) {
        const target = { shopId: batch.shopId, installationGeneration: batch.installationGeneration };
        summary.shops += 1;
        try {
          const credential = await input.credentials.acquire(target);
          if (credential.kind !== 'usable') throw credentialFailure(credential);
          const reader = createCatalogReader(
            createCatalogTransport({
              shop: credential.shopDomain,
              accessToken: credential.accessToken,
              ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
            }),
          );
          const observation = await reader.productPresence(batch.shopGid, batch.productIds);
          if ((await input.core.productPresence.apply(batch, observation)) !== 'applied') continue;
          summary.marked += observation.deleted.length;
          summary.checked += observation.present.length;
          if (observation.deleted.length)
            try {
              input.observability?.logger.info('product_presence', {
                shopId: batch.shopId,
                installationGeneration: batch.installationGeneration,
                count: observation.deleted.length,
              });
            } catch {}
        } catch (error) {
          summary.failed += 1;
          backoff.set(batch.shopId, now + SHOP_BACKOFF_MS);
          try {
            input.onFailure?.(new WorkerTargetFailure(target, error, 'Product presence read failed'));
          } catch {}
        }
      }
      return summary;
    },
  };
}
