import type { DurableCore, LeftoverFieldsPage } from '@insignia/database';
import type { Observability } from '@insignia/observability';
import {
  type AdminCredentialSource,
  createLeftoverProductFieldsAdapter,
  createPublicationAdminHttpTransport,
  type ProductFields,
} from '@insignia/shopify';
import { WorkerTargetFailure, withCredentialCause } from './failure-detail.js';

/** A pass takes at most this many turns of one page (50 products) for this many shops. */
const TURNS_PER_PASS = 5;
const SHOPS_PER_TURN = 2;
/** A shop whose page failed is left alone this long. */
const SHOP_BACKOFF_MS = 5 * 60_000;
/** The removal is sent within this of its fence, which lasts two minutes: any late arrival still falls inside it. */
const DISPATCH_WITHIN_MS = 30_000;

const FIELD = /^([0-9a-f]{32}):[1-9][0-9]{0,9}:(?:pending|ready|required|optional)$/;
/** Every field the product has was written by an installation that ended. One field of the current installation, or
 * one Insignia never writes, leaves the product alone. */
function leftOver({ registration, policy }: ProductFields, ended: ReadonlySet<string>): boolean {
  const values = [registration, policy].filter((value) => value !== null);
  return values.length > 0 && values.every((value) => ended.has(FIELD.exec(value)?.[1] ?? ''));
}

/**
 * After a reinstall: removes the product fields earlier installations left in Shopify, which keep a product from
 * being bought until it is published again (publication-flow.md). `INSIGNIA_LEFTOVER_PRODUCT_FIELDS=on|off` (default
 * on); any other value fails at startup.
 *
 * Each page is read first; only when it has leftovers are those products fenced, read again, cleaned in one request
 * and read back. The place in the shop's products is durable, so a restart, a throttled shop or a failure resumes at
 * the page it was on; a page already cleaned reads as clean. A removal without a certain outcome keeps its fence, so
 * no publication is recorded for these products until the request can no longer arrive.
 */
export function createWorkerLeftoverProductFields(input: {
  core: Pick<DurableCore, 'leftoverProductFields'>;
  env: Record<string, string | undefined>;
  credentials: AdminCredentialSource;
  /** One failed page; the reconciliation's failure reporter logs it. Must not throw. */
  onFailure?: (failure: WorkerTargetFailure) => void;
  observability?: Pick<Observability, 'logger'>;
  fetchImpl?: typeof fetch;
  clock?: () => number;
}) {
  const mode = input.env.INSIGNIA_LEFTOVER_PRODUCT_FIELDS ?? 'on';
  if (mode !== 'on' && mode !== 'off') throw new Error('INSIGNIA_LEFTOVER_PRODUCT_FIELDS must be on or off');
  if (mode === 'off') return undefined;
  const clock = input.clock ?? Date.now;
  const store = input.core.leftoverProductFields;
  const backoff = new Map<string, number>();

  /** The number of products cleaned. */
  async function clean(page: LeftoverFieldsPage, credentials: AdminCredentialSource): Promise<number> {
    const tenant = {
      shopId: page.shopId,
      installationGeneration: page.installationGeneration,
      shopifyShopId: page.shopGid,
    };
    const admin = createLeftoverProductFieldsAdapter({
      transport: createPublicationAdminHttpTransport({
        credentials,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      }),
    });
    const ended = new Set(page.endedGenerations);
    const read = async () => {
      const { products, next } = await admin.read(tenant, page.after);
      const ids = products.filter((product) => leftOver(product, ended)).map((product) => product.productId);
      return { next, ids };
    };
    const first = await read();
    let cleaned = 0;
    if (first.ids.length) {
      const fencedAt = clock();
      const free = await store.fence(
        page,
        first.ids.map((id) => id.replace('gid://shopify/Product/', '')),
      );
      if (!free) return 0;
      let sent = false;
      const fenced = async () =>
        (await read()).ids.filter((id) => free.includes(id.replace('gid://shopify/Product/', '')));
      try {
        // Read again: a publication may have finished between the first read and the fence.
        const ids = free.length ? await fenced() : [];
        if (ids.length) {
          await admin.remove(tenant, ids, () => {
            sent = clock() - fencedAt < DISPATCH_WITHIN_MS;
            return sent;
          });
          if ((await fenced()).length) throw new Error('Leftover product fields are still there');
          cleaned = ids.length;
        }
      } catch (error) {
        if (!sent) await store.release(page);
        throw error;
      }
      await store.release(page);
    }
    await store.advance(page, first.next);
    return cleaned;
  }

  return {
    async runOnce(): Promise<{ pages: number; cleaned: number; failed: number }> {
      const summary = { pages: 0, cleaned: 0, failed: 0 };
      const now = clock();
      for (const [shopId, until] of backoff) if (until <= now) backoff.delete(shopId);
      for (let turn = 0; turn < TURNS_PER_PASS; turn++) {
        const pages = await store.selectDue({ shops: SHOPS_PER_TURN, excludeShopIds: [...backoff.keys()] });
        if (!pages.length) break;
        for (const page of pages) {
          summary.pages += 1;
          try {
            const cleaned = await withCredentialCause(input.credentials, (credentials) => clean(page, credentials));
            summary.cleaned += cleaned;
            if (cleaned)
              try {
                input.observability?.logger.info('leftover_product_fields', {
                  shopId: page.shopId,
                  installationGeneration: page.installationGeneration,
                  count: cleaned,
                });
              } catch {}
          } catch (error) {
            summary.failed += 1;
            backoff.set(page.shopId, now + SHOP_BACKOFF_MS);
            try {
              input.onFailure?.(new WorkerTargetFailure(page, error, 'Leftover product fields not removed'));
            } catch {}
          }
        }
      }
      return summary;
    },
  };
}
