import { MAX_INCLUDED_PRODUCTS } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import {
  bestSellingPublished,
  configuredAmong,
  customizationOff,
  inEffectOutside,
  type PublishedProduct,
  publishedOutside,
} from './config-summary.js';
import { currentPublication, publicationOpen } from './current-publication.js';
import { markShopifyProductDeleted } from './product-presence.js';
import { createTenantRepository } from './tenant.js';

/**
 * Which products a plan with a limited number of products includes (#1332): the one answer for the Designer, price,
 * publish and admin. Product numbers throughout. `places` is the plan's number, and each number has its own stored
 * choice (migration 20261224000100). A plan without a number asks nothing here: it includes every product.
 *
 * - The owner's choice stays as it is; only a publish fills a free place in it. It belongs to one change of plan: once a
 *   plan is in force that every published product fits, it counts as an automatic choice (`endChoices`).
 * - Without one, the first publishes take the places. When published products are left over while there is room, or were
 *   published after the choice (so on a bigger plan), the best sellers get the places. That is stored, once.
 * - A product deleted in Shopify holds no place, and neither does one whose customization was taken off (#1357). It
 *   keeps its place while a publish or take-off of it is running.
 */
export type IncludedProducts = {
  productIds: string[];
  /** Stored products that no longer hold their place: deleted in Shopify, or customization taken off. */
  freedIds: string[];
  /** The store owner chose them. */
  chosen: boolean;
};
/** The products as they will be kept, and which stored choice that is: a new choice is saved only over that one. */
export type UpcomingProducts = IncludedProducts & { version: string };
export type IncludedProductsScope = { shopId: string; installationGeneration: string };

type State = UpcomingProducts & {
  /** Nobody chose, and these no longer are the products to include: `fill` adds to them, `replace` starts again. */
  settle: 'fill' | 'replace' | null;
};
const PRODUCT = /^[1-9][0-9]{0,19}$/;
function assertPlaces(places: number) {
  if (!Number.isInteger(places) || places < 1 || places > MAX_INCLUDED_PRODUCTS)
    throw new TypeError('Invalid number of included products');
}

/** Those whose customization was taken off, with nothing of them running. First what runs, then what sells: a publish
 * that ends in between never frees its product's place, and a new one waits for the shop's lock. */
async function takenOff(db: DatabaseExecutor, shopId: string, productIds: readonly string[]): Promise<string[]> {
  const idle: string[] = [];
  for (const { productId, configId } of await customizationOff(db, shopId, productIds))
    if (!publicationOpen(await currentPublication(db, shopId, configId))) idle.push(productId);
  return (await customizationOff(db, shopId, idle)).map(({ productId }) => productId);
}

async function readState(db: DatabaseExecutor, scope: IncludedProductsScope, places: number): Promise<State> {
  assertPlaces(places);
  const stored = (
    await sql<{ entry: { products: string[]; chosen: boolean; at: string } | null; free: string | null }>`
      SELECT CASE WHEN included_products_generation=${scope.installationGeneration}::bigint
          THEN included_products->${String(places)}::text END AS entry,
        CASE WHEN free_product_generation=${scope.installationGeneration}::bigint THEN free_product_id END AS free
      FROM merchant_preferences WHERE shop_id=${scope.shopId}`.execute(db)
  ).rows[0];
  // An older image writes only `free_product_id`; one that differs was chosen or published there, after ours.
  const older = places === 1 && stored?.free && stored.entry?.products[0] !== stored.free ? stored.free : null;
  const version = older ? `free:${older}` : (stored?.entry?.at ?? 'none');
  const entry = older ? { products: [older], chosen: true, at: null } : (stored?.entry ?? null);
  const products = entry?.products ?? [];
  const deleted = new Set(
    products.length
      ? (
          await sql<{ product_id: string }>`SELECT external_product_id AS product_id FROM product_configs
            WHERE shop_id=${scope.shopId} AND external_product_id=ANY(${products}::text[])
              AND shopify_deleted_at IS NOT NULL`.execute(db)
        ).rows.map((row) => row.product_id)
      : [],
  );
  const present = products.filter((id) => !deleted.has(id));
  const off = new Set(await takenOff(db, scope.shopId, present));
  const productIds = present.filter((id) => !off.has(id));
  const state = { productIds, freedIds: [...deleted, ...off], chosen: entry?.chosen ?? false, version };
  const outside = (since: string | null) => publishedOutside(db, scope.shopId, products, since);
  let settle: State['settle'] = null;
  if (!state.chosen) {
    if (!entry ? await outside(null) : await outside(entry.at)) settle = 'replace';
    else if (entry && productIds.length < places && (await outside(null))) settle = 'fill';
  }
  return { ...state, settle };
}

/** The stored choices of preferences `p`, one row each. One of an older image has no time of its own (see `readState`). */
const choices = (generation: ReturnType<typeof sql>) => sql`(
    SELECT e.key AS places, e.value->'products' AS products, (e.value->>'chosen')::boolean AS chosen,
      (e.value->>'at')::timestamptz AS at
    FROM jsonb_each(CASE WHEN p.included_products_generation=${generation} THEN p.included_products ELSE '{}'::jsonb END) e
    WHERE e.key<>'1' OR p.free_product_generation IS DISTINCT FROM ${generation}
      OR e.value#>>'{products,0}'=p.free_product_id
    UNION ALL SELECT '1', jsonb_build_array(p.free_product_id), true, p.updated_at
    WHERE p.free_product_generation=${generation} AND p.free_product_id IS DISTINCT FROM
      (CASE WHEN p.included_products_generation=${generation} THEN p.included_products#>>'{1,products,0}' END)) c`;

/** Stores the products for this number. Under the shop's lock. */
async function store(
  tx: DatabaseExecutor,
  scope: IncludedProductsScope,
  places: number,
  productIds: readonly string[],
  chosen: boolean,
): Promise<IncludedProducts> {
  assertPlaces(places);
  if (
    !productIds.length ||
    productIds.length > places ||
    new Set(productIds).size !== productIds.length ||
    productIds.some((id) => !PRODUCT.test(id))
  )
    throw new TypeError('Invalid included products');
  const generation = sql`${scope.installationGeneration}::bigint`;
  const entry = sql`jsonb_build_object(${String(places)}::text, jsonb_build_object(
    'products', ${JSON.stringify(productIds)}::jsonb, 'chosen', ${chosen}::boolean, 'at', clock_timestamp()))`;
  // Images before this one read the one product of one place here.
  const older = places === 1 ? sql`, free_product_id=${productIds[0]}, free_product_generation=${generation}` : sql``;
  await sql`INSERT INTO merchant_preferences(shop_id) VALUES(${scope.shopId}) ON CONFLICT(shop_id) DO NOTHING`.execute(
    tx,
  );
  await sql`UPDATE merchant_preferences SET
      included_products=(CASE WHEN included_products_generation=${generation} THEN included_products ELSE '{}'::jsonb END)||${entry},
      included_products_generation=${generation}, updated_at=clock_timestamp()${older}
    WHERE shop_id=${scope.shopId}`.execute(tx);
  return { productIds: [...productIds], freedIds: [], chosen };
}

/** The products when the automatic choice is due: the stored ones that stay, then the best sellers. */
async function withBestSellers(db: DatabaseExecutor, scope: IncludedProductsScope, places: number, state: State) {
  const kept = state.settle === 'fill' ? state.productIds : [];
  const added = await bestSellingPublished(db, scope.shopId, { except: kept, limit: places - kept.length });
  return [...kept, ...added.map(({ productId }) => productId)];
}
const answer = ({ productIds, freedIds, chosen }: State): IncludedProducts => ({ productIds, freedIds, chosen });

/** The included products now; stores the automatic choice when it is due. Under the shop's lock. */
async function settle(tx: DatabaseExecutor, scope: IncludedProductsScope, places: number): Promise<IncludedProducts> {
  const state = await readState(tx, scope, places);
  if (!state.settle) return answer(state);
  return store(tx, scope, places, await withBestSellers(tx, scope, places, state), false);
}

export function createIncludedProductsRepository(db: Kysely<Database>) {
  return {
    /** What the plan in force includes. Writes only when the automatic choice is due. */
    async read(scope: IncludedProductsScope, places: number): Promise<IncludedProducts> {
      const state = await readState(db, scope, places);
      if (!state.settle) return answer(state);
      return withTransaction(db, async (tx) => {
        // An installation that ended meanwhile includes nothing.
        if (!(await createTenantRepository(tx).lockActiveAuthorizationScope(scope)))
          return { productIds: [], freedIds: [], chosen: false };
        return settle(tx, scope, places);
      });
    },
    /** What a plan with this many places will include, also before it starts. Stores nothing. */
    async upcoming(scope: IncludedProductsScope, places: number, tx: DatabaseExecutor = db): Promise<UpcomingProducts> {
      const state = await readState(tx, scope, places);
      const { version } = state;
      return state.settle
        ? { productIds: await withBestSellers(tx, scope, places, state), freedIds: [], chosen: false, version }
        : { ...answer(state), version };
    },
    /** A plan with this many places (null: no limit) was seen in force, with no smaller one coming. When every product
     * fits it, the owner's choices made before that moment are over, so the next smaller plan asks again. The products
     * stay as an automatic choice. */
    async endChoices(scope: IncludedProductsScope, places: number | null, before: string): Promise<void> {
      const generation = sql`${scope.installationGeneration}::bigint`;
      const over = sql`p.shop_id=${scope.shopId} AND EXISTS (SELECT 1 FROM ${choices(generation)}
        WHERE c.chosen AND c.at<${before}::timestamptz)`;
      if (!(await sql`SELECT 1 FROM merchant_preferences p WHERE ${over}`.execute(db)).rows.length) return;
      await withTransaction(db, async (tx) => {
        if (!(await createTenantRepository(tx).lockActiveAuthorizationScope(scope))) return;
        // A take-off that still runs can be undone, and then its product doesn't fit.
        if (places !== null) {
          const { productIds } = await readState(tx, scope, places);
          if (await inEffectOutside(tx, scope.shopId, productIds)) return;
        }
        await sql`UPDATE merchant_preferences p SET included_products_generation=${generation},
            included_products=(SELECT jsonb_object_agg(c.places, jsonb_build_object('products', c.products,
              'chosen', c.chosen AND c.at>=${before}::timestamptz, 'at', c.at)) FROM ${choices(generation)})
          WHERE ${over}`.execute(tx);
      });
    },
    /** Every published product, best sellers first. */
    published: (shopId: string): Promise<PublishedProduct[]> => bestSellingPublished(db, shopId),
  };
}

/**
 * Gives this product a place for its publish, or refuses. The caller holds the shop's lock, so two publishes never take
 * the same last place. `gone`: included products that Shopify said no longer exist; the place of one is free, and when
 * this publish needs it, their setups are marked as deleted.
 */
export async function takeIncludedPlace(
  tx: DatabaseExecutor,
  scope: IncludedProductsScope,
  places: number,
  productId: string,
  gone: readonly string[] = [],
): Promise<'included' | 'full'> {
  const included = await settle(tx, scope, places);
  if (included.productIds.includes(productId)) return 'included';
  let kept = included.productIds;
  if (kept.length >= places) {
    kept = kept.filter((id) => !gone.includes(id));
    if (kept.length >= places) return 'full';
    for (const id of included.productIds) if (gone.includes(id)) await markShopifyProductDeleted(tx, scope.shopId, id);
  }
  await store(tx, scope, places, [...kept, productId], included.chosen);
  return 'included';
}

/**
 * Stores the store owner's choice, if the stored one is still the one they saw (`version`). `changed`: nothing is
 * stored; someone chose or published meanwhile, or a product no longer has a setup. The caller holds the shop's lock.
 */
export async function chooseIncludedProducts(
  tx: DatabaseExecutor,
  scope: IncludedProductsScope,
  places: number,
  productIds: readonly string[],
  version: string,
): Promise<'chosen' | 'changed'> {
  const stored = await readState(tx, scope, places);
  // The same choice sent again, after its answer got lost.
  if (
    stored.chosen &&
    stored.productIds.length + stored.freedIds.length === productIds.length &&
    [...stored.productIds, ...stored.freedIds].every((id) => productIds.includes(id))
  )
    return 'chosen';
  if (stored.version !== version) return 'changed';
  if ((await configuredAmong(tx, scope.shopId, productIds)).length !== productIds.length) return 'changed';
  await store(tx, scope, places, productIds, true);
  return 'chosen';
}
