import type { DurableCore } from '@insignia/database';
import type { Observability } from '@insignia/observability';
import { createCatalogReader, createCatalogTransport } from '@insignia/shopify';
import { credentialFailure, WorkerTargetFailure } from './failure-detail.js';

type Target = { shopId: string; installationGeneration: string };
type OfflineCredential =
  | { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date; credentialVersion?: string }
  | Parameters<typeof credentialFailure>[0];

const REST_MS = 5 * 60_000;
const SHOP_BACKOFF_MS = 60 * 60_000;
const SHOPS_PER_PASS = 5;
const PRODUCTS_PER_SHOP = 100;

/**
 * A batch applies only when the answer has no GraphQL errors and names the tenant's shop. A 401
 * forces no refresh.
 */
export function createWorkerProductPresence(input: {
  core: Pick<DurableCore, 'productPresence'>;
  env: Record<string, string | undefined>;
  /** Acquired outside every database lock. */
  credentials: { acquire(scope: Target): Promise<OfflineCredential> };
  onFailure?: (failure: WorkerTargetFailure) => void;
  onSuccess?: (target: { shopId: string; installationGeneration: string }) => void;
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
      // A failed selection rests the sweep too, so it is reported once per rest, not every tick.
      restUntil = now + REST_MS;
      const batches = await input.core.productPresence.selectDue({
        shops: SHOPS_PER_PASS,
        products: PRODUCTS_PER_SHOP,
        excludeShopIds: [...backoff.keys()],
      });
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
          input.onSuccess?.(target);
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
