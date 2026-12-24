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

/** A pass takes one page (50 products, at most 4 requests) of this many shops. The shop's own publishes share its
 * Admin API budget, and one that is throttled halfway can leave a product offline. */
const SHOPS_PER_PASS = 5;
/** A shop whose page failed, or that is using its Admin API budget itself, is left alone this long. */
const SHOP_BACKOFF_MS = 5 * 60_000;
/** After a deploy, a web process from before the fence can still be finishing a publish, and it would not wait for a
 * removal. The first pass waits until every such process and its last request are gone. */
const START_DELAY_MS = 10 * 60_000;
/** The removal is sent within this of its fence, which lasts two minutes: any late arrival still falls inside it. */
const DISPATCH_WITHIN_MS = 30_000;

const FIELD = /^([0-9a-f]{32}):[1-9][0-9]{0,9}:(?:pending|ready|required|optional)$/;
/** What a finished publication leaves: the same installation and number in both fields. */
const FINISHED = /^([0-9a-f]{32}):([1-9][0-9]{0,9}):ready \1:\2:(?:required|optional)$/;
/** Shopify writes a copy's fields while it creates the copy. A publication of the product itself comes later: someone
 * has to set it up first, and every publication writes its registration again. */
const COPIED_WITHIN_MS = 10_000;

/**
 * `ended`: every field the product has was written by an installation that ended.
 * `copied`: a finished pair of the current installation that nobody wrote since Shopify created the product, so
 * Shopify's Duplicate brought it. This holds without our records, so a product whose publication a restored database
 * no longer knows is not taken for a copy; the fence also asks the records.
 * `newer`: such a pair, but written later. Left alone: normally the product's own publication.
 * Anything else, half-written fields or a value Insignia never writes, leaves the product alone.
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
 * Removes the product fields that belong to no publication of their product: those earlier installations left in
 * Shopify, and those Shopify's Duplicate copied. They keep a product from being bought until it is published
 * (publication-flow.md). `INSIGNIA_LEFTOVER_PRODUCT_FIELDS=on|off` (default on); any other value fails at startup. The
 * first pass comes some minutes after the start.
 *
 * Each page is read first; only when it has leftovers are those products fenced, read again, cleaned in one request
 * and read back. The place in the shop's products is durable, so a restart, a throttled shop or a failure resumes at
 * the page it was on; a page already cleaned reads as clean. A removal without a certain outcome keeps its fence, so
 * no publication is recorded for these products until the request can no longer arrive. After the last page, that page
 * is read again every 5 minutes, because new products come last. A cursor Shopify no longer accepts starts the shop
 * over at its first product.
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
  const startAt = clock() + START_DELAY_MS;
  const backoff = new Map<string, number>();
  /** Products already logged as `unrecorded_product_fields`: once per process, not at every check. */
  const logged = new Set<string>();

  /** The number of products cleaned. Once `stopping`, nothing more is sent but the check of a removal already sent. */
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
      // Shopify has no code for a cursor it refuses: then the first page still answers. The failure is reported as any
      // other, so the shop starts over after its rest.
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
      // Only for the reason the fence was asked for: it checks the records of copies alone.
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
    /** `stopping` is asked between shops and requests, so a worker that is shutting down is not held up. */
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
