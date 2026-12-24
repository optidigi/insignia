import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { MerchantPresentation, PublishedConfigDto, SelectedProductSetup } from '@insignia/contracts';
import { type Kysely, sql, type Transaction } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import {
  createLivePriceVersions,
  type MethodPrice,
  type PriceVersion,
  preparePriceVersion,
  sameSetup,
  withInheritedPrice,
} from './live-price-version.js';
import { UNPREPARED_PUBLICATION_LAPSE } from './publication.js';

/**
 * A method's price in the shop (#1331). Saving it gives every live product that uses it a new version at once, without
 * a write to Shopify. A product that is being published, taken off or put back on sale keeps its version until that
 * ends: the price waits on the product (`waiting_prices`), and the request that ends it, or the worker, puts it live.
 */

/** Live products with the method: how many get its price, and how many have only prices of their own. */
export type LivePriceUse = { changed: number; own: number };
type Effect =
  | 'none'
  | 'own'
  | 'same'
  /** `clean`: the draft then holds nothing the shop doesn't have. */
  | { version: PriceVersion; clean: boolean; sourceDraftVersion: string };
/** One product, by the versions it has now. `busy`: a publish, take-off or hold is still working on it. */
type Product = {
  configId: string;
  draftVersion: string;
  /** The version shoppers have, or had until `busy`. */
  live: string | null;
  /** The version a running publish puts live. */
  next: string | null;
  busy: boolean;
};
type Version = { published: PublishedConfigDto; presentation: MerchantPresentation; sourceDraftVersion: string };
/** The slow part of a save, done before the shop's lock so that shoppers don't wait for it. */
export type PreparedLivePrices = ReadonlyMap<string, { product: Product; effect: Effect }>;
/** The drafts that use the method, by config, worked out before the lock: from which version, and as the save leaves
 * them. `json`: the draft to write, or null when nothing in it changes. */
export type PreparedDrafts = ReadonlyMap<
  string,
  { fromVersion: string; draftVersion: string; setup: SelectedProductSetup; json: string | null }
>;
export type LivePriceRepository = ReturnType<typeof createLivePriceRepository>;

const same = (a: Product, b: Product) =>
  a.draftVersion === b.draftVersion && a.live === b.live && a.next === b.next && a.busy === b.busy;
const usesMethod = (value: ReturnType<typeof sql>, methodId: string) => sql`EXISTS (SELECT 1 FROM jsonb_each(
    CASE WHEN jsonb_typeof(${value}#>'{selectedSetup,methodBindings}')='object'
      THEN ${value}#>'{selectedSetup,methodBindings}' ELSE '{}'::jsonb END) b WHERE b.value->>'catalogMethodId'=${methodId})`;

/** Also a copy from before #1399, which has the method without a link. */
const offersMethod = (value: ReturnType<typeof sql>, methodId: string) => sql`(${usesMethod(value, methodId)}
    OR ${value}#>'{selectedSetup,product,methods}' @> ${JSON.stringify([{ id: methodId }])}::jsonb)`;

/** Of product config `c` in shop `s`: the live version `l`, the latest request `q`, and whether something still runs. */
const STATE = sql`LEFT JOIN LATERAL (SELECT o.revision_id, o.operation_sequence FROM publication_operations o
      WHERE o.shop_id=c.shop_id AND o.config_id=c.config_id AND o.operation_id=c.effective_operation_id
        AND o.status='activated' AND o.installation_generation=s.current_generation
        AND o.expected_projection->>'mode'='required') l ON true
    LEFT JOIN LATERAL (SELECT p.revision_id, CASE WHEN n.operation_id IS NULL
          THEN p.updated_at>clock_timestamp()-${sql.lit(UNPREPARED_PUBLICATION_LAPSE)}::interval
          ELSE n.status IN ('requested','acknowledged','observed') END AS runs
      FROM m5_current_publication_pointer p
      LEFT JOIN publication_operations n ON n.shop_id=p.shop_id AND n.config_id=p.config_id AND n.operation_id=p.revision_id
      WHERE p.shop_id=c.shop_id AND p.config_id=c.config_id AND p.installation_generation=s.current_generation) q ON true
    CROSS JOIN LATERAL (SELECT COALESCE(q.runs,false) OR EXISTS (SELECT 1 FROM m5_activation_state a
      WHERE a.shop_id=c.shop_id AND a.config_id=c.config_id AND a.hold IS NOT NULL
        AND a.kind NOT IN ('RESTORED','RESOLVED','ABANDON_RESTORED')) AS busy) b`;

async function products(
  db: DatabaseExecutor,
  shopId: string,
  filter: { methodId: string } | { configId: string },
  lock = false,
): Promise<Product[]> {
  const rows = await sql<{
    config_id: string;
    draft_version: string;
    live: string | null;
    next: string | null;
    busy: boolean;
  }>`SELECT c.config_id, c.draft_version::text, v.live, v.next, b.busy
    FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id ${STATE}
    CROSS JOIN LATERAL (SELECT
      CASE WHEN b.busy OR publication_is_live(c.shop_id,c.config_id,l.operation_sequence,c.publication_sequence)
        THEN l.revision_id END AS live,
      CASE WHEN q.runs THEN q.revision_id END AS next) v
    WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL AND (v.live IS NOT NULL OR v.next IS NOT NULL)
      AND ${
        'configId' in filter
          ? sql`c.config_id=${filter.configId}`
          : sql`EXISTS (SELECT 1 FROM config_revision_presentation p WHERE p.shop_id=c.shop_id
              AND p.revision_id IN (v.live,v.next) AND ${offersMethod(sql`p.presentation_value`, filter.methodId)})`
      }
    ORDER BY c.config_id ${lock ? sql`FOR UPDATE OF c` : sql``}`.execute(db);
  return rows.rows.map((row) => ({
    configId: row.config_id,
    draftVersion: row.draft_version,
    live: row.live,
    next: row.next,
    busy: row.busy,
  }));
}

/** These versions, checked when they were written, and read a few at a time: a large one is hundreds of kilobytes. */
async function versions(db: DatabaseExecutor, shopId: string, list: readonly Product[]) {
  const rows = await sql<{
    revision_id: string;
    published_value: PublishedConfigDto;
    presentation_value: MerchantPresentation;
    source_draft_version: string;
  }>`SELECT r.revision_id, r.published_value, p.presentation_value, p.source_draft_version::text
    FROM config_revisions r JOIN config_revision_presentation p ON p.shop_id=r.shop_id AND p.revision_id=r.revision_id
    WHERE r.shop_id=${shopId} AND r.revision_id=ANY(${list.flatMap((item) => [item.live, item.next].filter((id) => id !== null))}::text[])`.execute(
    db,
  );
  return new Map<string, Version>(
    rows.rows.map((row) => [
      row.revision_id,
      {
        published: row.published_value,
        presentation: row.presentation_value,
        sourceDraftVersion: row.source_draft_version,
      },
    ]),
  );
}

async function draftSetup(db: DatabaseExecutor, shopId: string, configId: string) {
  const row = await sql<{ setup: SelectedProductSetup | null }>`SELECT draft_value->'selectedSetup' AS setup
    FROM product_configs WHERE shop_id=${shopId} AND config_id=${configId}`.execute(db);
  return row.rows[0]?.setup ?? null;
}

/** What one price does to a product, without making the version: its live version decides, or else the coming one. */
function useOf(product: Product, found: ReadonlyMap<string, Version>, price: Omit<MethodPrice, 'by'>) {
  const uses = [product.live, product.next].map((id) => {
    const version = id === null ? undefined : found.get(id);
    const setup = version?.presentation.selectedSetup;
    return version && setup ? withInheritedPrice(version.published, setup, price) : 'none';
  });
  return uses.some((use) => typeof use === 'object') ? 'changed' : uses.includes('own') ? 'own' : 'none';
}

/** The live version with these prices. */
function effectOf(
  shopId: string,
  configId: string,
  revisionId: string,
  live: Version | undefined,
  prices: readonly MethodPrice[],
  draft: SelectedProductSetup | null,
): Effect {
  if (!live?.presentation.selectedSetup) return 'none';
  let { published } = live;
  let setup = live.presentation.selectedSetup;
  let effect: 'none' | 'own' | 'same' = 'none';
  for (const price of prices) {
    const next = withInheritedPrice(published, setup, price);
    if (typeof next === 'object') {
      ({ published, setup } = next);
      effect = 'same';
    } else if (effect === 'none') effect = next;
  }
  if (effect !== 'same' || JSON.stringify(published.pricingRules) === JSON.stringify(live.published.pricingRules))
    return effect;
  return {
    version: preparePriceVersion(shopId, {
      configId,
      fromRevisionId: revisionId,
      revisionId: randomUUID(),
      published,
      presentation: { ...live.presentation, selectedSetup: setup },
    }),
    clean: draft !== null && sameSetup(draft, setup),
    sourceDraftVersion: live.sourceDraftVersion,
  };
}

const inBatches = async <T>(list: readonly T[], size: number, run: (batch: readonly T[]) => Promise<void>) => {
  for (let at = 0; at < list.length; at += size) await run(list.slice(at, at + size));
};

export function createLivePriceRepository(db: Kysely<Database>) {
  async function effect(executor: DatabaseExecutor, shopId: string, product: Product, prices: readonly MethodPrice[]) {
    const found = await versions(executor, shopId, [product]);
    if (product.busy) {
      const use = useOf(product, found, prices[0]!);
      return use === 'changed' ? 'same' : use;
    }
    if (product.live === null) return 'none';
    return effectOf(
      shopId,
      product.configId,
      product.live,
      found.get(product.live),
      prices,
      await draftSetup(executor, shopId, product.configId),
    );
  }

  /** One product, once nothing runs on it any more: its waiting prices go live, or end with its customization. */
  async function settle(shopId: string, configId: string): Promise<void> {
    const waits = await sql`SELECT 1 FROM product_configs WHERE shop_id=${shopId} AND config_id=${configId}
      AND waiting_prices IS NOT NULL`.execute(db);
    if (!waits.rows.length) return;
    await withTransaction(db, async (tx) => {
      const current = await sql`SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id
        AND i.generation=s.current_generation WHERE s.shop_id=${shopId} AND i.deactivated_at IS NULL
        FOR UPDATE OF s, i`.execute(tx);
      if (!current.rows.length) return;
      const row = await sql<{ waiting: Record<string, Omit<MethodPrice, 'methodId'>> | null }>`SELECT
        waiting_prices AS waiting FROM product_configs WHERE shop_id=${shopId} AND config_id=${configId}
        FOR UPDATE`.execute(tx);
      const prices = Object.entries(row.rows[0]?.waiting ?? {}).map(([methodId, price]) => ({ methodId, ...price }));
      const last = prices.at(-1);
      if (!last) return;
      const product = (await products(tx, shopId, { configId }))[0];
      if (product?.busy) return;
      const outcome = product ? await effect(tx, shopId, product, prices) : 'none';
      if (product && typeof outcome === 'object')
        await createLivePriceVersions(tx, shopId, last.by, [withDraft(product, outcome)]);
      await sql`UPDATE product_configs SET waiting_prices=NULL WHERE shop_id=${shopId} AND config_id=${configId}`.execute(
        tx,
      );
    });
  }

  return {
    /** The counts a save of this method's price would have now. */
    async use(shopId: string, methodId: string, currency: string): Promise<LivePriceUse> {
      const result = { changed: 0, own: 0 };
      await inBatches(await products(db, shopId, { methodId }), 25, async (batch) => {
        const found = await versions(db, shopId, batch);
        for (const product of batch) {
          const use = useOf(product, found, { methodId, amount: '0', currency });
          if (use !== 'none') result[use]++;
        }
        await setImmediate();
      });
      return result;
    },

    /** Reads, checks and hashes the new versions. Nothing here is trusted later: `save` redoes what changed since. */
    async prepare(shopId: string, price: MethodPrice, drafts: PreparedDrafts): Promise<PreparedLivePrices> {
      const prepared = new Map<string, { product: Product; effect: Effect }>();
      await inBatches(await products(db, shopId, { methodId: price.methodId }), 25, async (batch) => {
        const found = await versions(db, shopId, batch);
        for (const product of batch) {
          if (product.busy || product.live === null) continue;
          const draft = drafts.get(product.configId);
          prepared.set(product.configId, {
            product: { ...product, draftVersion: draft?.draftVersion ?? product.draftVersion },
            effect: effectOf(
              shopId,
              product.configId,
              product.live,
              found.get(product.live),
              [price],
              draft?.setup ?? null,
            ),
          });
          await setImmediate();
        }
      });
      return prepared;
    },

    /** Writes the prepared drafts of a saved method, and returns the products whose draft changed since. Caller holds the
     * shop's lock. */
    async saveDrafts(
      tx: Transaction<Database>,
      shopId: string,
      methodId: string,
      prepared: PreparedDrafts,
    ): Promise<string[]> {
      const now = await sql<{ config_id: string; draft_version: string }>`SELECT c.config_id, c.draft_version::text
        FROM product_configs c WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL
          AND ${usesMethod(sql`c.draft_value`, methodId)} ORDER BY c.config_id FOR UPDATE`.execute(tx);
      const current = (row: { config_id: string; draft_version: string }) =>
        prepared.get(row.config_id)?.fromVersion === row.draft_version;
      const changed = now.rows.filter(current).flatMap((row) => {
        const json = prepared.get(row.config_id)?.json;
        return json ? [`{"config":${JSON.stringify(row.config_id)},"value":${json}}`] : [];
      });
      await inBatches(changed, 50, async (batch) => {
        await sql`UPDATE product_configs c SET draft_value=v.value, draft_version=c.draft_version+1, updated_at=now()
          FROM jsonb_to_recordset(${`[${batch.join()}]`}::jsonb) AS v(config text, value jsonb)
          WHERE c.shop_id=${shopId} AND c.config_id=v.config`.execute(tx);
      });
      return now.rows.filter((row) => !current(row)).map((row) => row.config_id);
    },

    /** Part of saving the price. Caller holds the shop's lock and has written the drafts. */
    async save(
      tx: Transaction<Database>,
      shopId: string,
      price: MethodPrice,
      prepared: PreparedLivePrices,
    ): Promise<LivePriceUse> {
      const { methodId } = price;
      // A price that still waited is replaced, also on a product that is no longer live.
      await sql`UPDATE product_configs SET waiting_prices=NULLIF(waiting_prices-${methodId}::text,'{}'::jsonb)
        WHERE shop_id=${shopId} AND waiting_prices IS NOT NULL`.execute(tx);
      const result = { changed: 0, own: 0 };
      const waiting: string[] = [];
      const live: Parameters<typeof createLivePriceVersions>[3][number][] = [];
      for (const product of await products(tx, shopId, { methodId }, true)) {
        const ready = prepared.get(product.configId);
        const outcome =
          ready && same(ready.product, product) ? ready.effect : await effect(tx, shopId, product, [price]);
        if (outcome === 'none') continue;
        if (outcome === 'own') {
          result.own++;
          continue;
        }
        result.changed++;
        if (product.busy) waiting.push(product.configId);
        else if (outcome !== 'same') live.push(withDraft(product, outcome));
      }
      await inBatches(live, 50, (batch) => createLivePriceVersions(tx, shopId, price.by, batch));
      if (waiting.length) {
        const value = JSON.stringify({ [methodId]: { amount: price.amount, currency: price.currency, by: price.by } });
        await sql`UPDATE product_configs SET waiting_prices=COALESCE(waiting_prices,'{}'::jsonb)||${value}::jsonb
          WHERE shop_id=${shopId} AND config_id=ANY(${waiting}::text[])`.execute(tx);
      }
      return result;
    },

    settle,

    /** The worker's pass, for a publish or take-off that nobody's request ended. One product that fails doesn't stop
     * the others; its error is thrown at the end. */
    async settleDue(limit: number): Promise<number> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid budget');
      const due = await sql<{ shop_id: string; config_id: string }>`SELECT c.shop_id, c.config_id
        FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation ${STATE}
        WHERE c.waiting_prices IS NOT NULL AND i.deactivated_at IS NULL AND NOT b.busy
        ORDER BY random() LIMIT ${limit}`.execute(db);
      const failures: unknown[] = [];
      for (const row of due.rows)
        await settle(row.shop_id, row.config_id).catch((error: unknown) => failures.push(error));
      if (failures.length) throw failures[0];
      return due.rows.length;
    },
  };
}
/** A version whose draft now has nothing more is the draft's own, so the product doesn't look changed. */
const withDraft = (product: Product, { version, clean, sourceDraftVersion }: Exclude<Effect, string>) => ({
  ...version,
  sourceDraftVersion: clean ? product.draftVersion : sourceDraftVersion,
});
