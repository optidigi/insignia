import type { DurableCore, LeftoverFieldsPage } from '@insignia/database';
import type { Observability } from '@insignia/observability';
import {
  type AdminCredentialSource,
  createLeftoverProductFieldsAdapter,
  createPublicationAdminHttpTransport,
  type ProductFields,
  PublicationAdminError,
} from '@insignia/shopify';
import { WorkerTargetFailure, withCredentialCause } from './failure-detail.js';

/**
 * The shop's publishes share its Admin API budget, and one throttled halfway can leave a product
 * offline.
 */
const SHOPS_PER_PASS = 5;
const SHOP_BACKOFF_MS = 5 * 60_000;
/**
 * A web process from before the fence may still be publishing after a deploy and would not wait
 * for a removal.
 */
const START_DELAY_MS = 10 * 60_000;
/** The fence lasts two minutes, so any late arrival still falls inside it. */
const DISPATCH_WITHIN_MS = 30_000;

const FIELD = /^([0-9a-f]{32}):[1-9][0-9]{0,9}:(?:pending|ready|required|optional)$/;
const FINISHED = /^([0-9a-f]{32}):([1-9][0-9]{0,9}):ready \1:\2:(?:required|optional)$/;
/**
 * Shopify writes a copy's fields while creating it; a publication of the product itself writes
 * them later.
 */
const COPIED_WITHIN_MS = 10_000;

/**
 * `copied` holds without our records, so a restored database can't make a published product look
 * like a copy. Half-written or foreign values are left alone.
 */
function classify(
  fields: ProductFields,
  ended: ReadonlySet<string>,
  current: string,
): 'ended' | 'copied' | 'newer' | null {
  const { registration, policy, createdAt, writtenAt } = fields;
  const values = [registration, policy].filter((value) => value !== null);
  if (values.length > 0 && values.every((value) => ended.has(FIELD.exec(value)?.[1] ?? ''))) return 'ended';
  if (writtenAt === null || FINISHED.exec(`${registration} ${policy}`)?.[1] !== current) return null;
  return writtenAt - createdAt <= COPIED_WITHIN_MS ? 'copied' : 'newer';
}

/**
 * A removal without a certain outcome keeps its fence, so no publication is recorded until the
 * request can no longer arrive.
 */
export function createWorkerLeftoverProductFields(input: {
  core: Pick<DurableCore, 'leftoverProductFields'>;
  env: Record<string, string | undefined>;
  credentials: AdminCredentialSource;
  onFailure?: (failure: WorkerTargetFailure) => void;
  onSuccess?: (target: { shopId: string; installationGeneration: string }) => void;
  observability?: Pick<Observability, 'logger'>;
  fetchImpl?: typeof fetch;
  clock?: () => number;
}) {
  const mode = input.env.INSIGNIA_LEFTOVER_PRODUCT_FIELDS ?? 'on';
  if (mode !== 'on' && mode !== 'off') throw new Error('INSIGNIA_LEFTOVER_PRODUCT_FIELDS must be on or off');
  if (mode === 'off') return undefined;
  const clock = input.clock ?? Date.now;
  const store = input.core.leftoverProductFields;
  const startAt = clock() + START_DELAY_MS;
  const backoff = new Map<string, number>();
  const logged = new Set<string>();

  async function clean(
    page: LeftoverFieldsPage,
    credentials: AdminCredentialSource,
    stopping: () => boolean,
  ): Promise<number> {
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
      const { products, next, busy } = await admin.read(tenant, page.after);
      const found = new Map<string, 'ended' | 'copied'>();
      const newer: string[] = [];
      for (const product of products) {
        const number = product.productId.replace('gid://shopify/Product/', '');
        const why = classify(product, ended, page.currentGeneration);
        if (why === 'newer') newer.push(number);
        else if (why) found.set(number, why);
      }
      return { next, found, newer, busy };
    };
    const first = await read().catch(async (error: unknown) => {
      // Shopify has no code for a refused cursor; the first page still answers, and the shop starts
      // over.
      if (page.after !== null && error instanceof PublicationAdminError && error.kind === 'graphql_error') {
        const answers = await admin.read(tenant, null).then(
          () => true,
          () => false,
        );
        if (answers) await store.restart(page);
      }
      throw error;
    });
    let cleaned = 0;
    if (first.found.size) {
      if (stopping()) return 0;
      // The merchant's own work goes first. The page is read again later.
      if (first.busy) throw new PublicationAdminError('throttled');
      const fencedAt = clock();
      const fence = await store.fence(
        page,
        [...first.found.keys()],
        [...first.found].filter(([, why]) => why === 'copied').map(([number]) => number),
      );
      if (!fence) return 0;
      const free = fence.products;
      let sent = false;
      const fenced = async () => {
        const { found } = await read();
        return free.filter((number) => found.has(number) && found.get(number) === first.found.get(number));
      };
      try {
        // Read again: a publication may have finished between the first read and the fence.
        const ids = free.length ? await fenced() : [];
        if (stopping()) {
          await store.release(page, fence);
          return 0;
        }
        if (ids.length) {
          await admin.remove(
            tenant,
            ids.map((number) => `gid://shopify/Product/${number}`),
            () => {
              sent = clock() - fencedAt < DISPATCH_WITHIN_MS;
              return sent;
            },
          );
          if ((await fenced()).length) throw new Error('Leftover product fields are still there');
          cleaned = ids.length;
        }
      } catch (error) {
        if (!sent) await store.release(page, fence);
        throw error;
      }
      await store.release(page, fence);
    }
    await store.advance(page, first.next);
    const key = (number: string) => `${page.shopId}:${number}`;
    const unseen = first.newer.filter((number) => !logged.has(key(number)));
    const unrecorded = unseen.length ? await store.unpublished(page, unseen) : [];
    if (unrecorded.length) {
      for (const number of unrecorded) logged.add(key(number));
      try {
        input.observability?.logger.warn('unrecorded_product_fields', {
          shopId: page.shopId,
          installationGeneration: page.installationGeneration,
          count: unrecorded.length,
        });
      } catch {}
    }
    return cleaned;
  }

  return {
    async runOnce(stopping: () => boolean = () => false): Promise<{ pages: number; cleaned: number; failed: number }> {
      const summary = { pages: 0, cleaned: 0, failed: 0 };
      const now = clock();
      if (now < startAt) return summary;
      for (const [shopId, until] of backoff) if (until <= now) backoff.delete(shopId);
      for (const page of await store.selectDue({ shops: SHOPS_PER_PASS, excludeShopIds: [...backoff.keys()] })) {
        if (stopping()) break;
        summary.pages += 1;
        try {
          const cleaned = await withCredentialCause(input.credentials, (credentials) =>
            clean(page, credentials, stopping),
          );
          input.onSuccess?.(page);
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
      return summary;
    },
  };
}
