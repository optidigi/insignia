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

/** The one answer for Designer, price, publish and admin. The owner's choice lasts until a plan fits every
 * product; without one, first publishes, then best sellers, take places. Deleted and taken-off products hold none. */
export type IncludedProducts = {
  productIds: string[];
  /** Deleted in Shopify, or customization taken off. */
  freedIds: string[];
  chosen: boolean;
};
/** A new choice is saved only over the stored one that this `version` names. */
export type UpcomingProducts = IncludedProducts & { version: string };
export type IncludedProductsScope = { shopId: string; installationGeneration: string };

type State = UpcomingProducts & {
  /** Nobody chose and these are out of date: `fill` adds to them, `replace` starts again. */
  settle: 'fill' | 'replace' | null;
};
const PRODUCT = /^[1-9][0-9]{0,19}$/;
function assertPlaces(places: number) {
  if (!Number.isInteger(places) || places < 1 || places > MAX_INCLUDED_PRODUCTS)
    throw new TypeError('Invalid number of included products');
}

/** First what runs, then what sells: a publish ending in between never frees its product's place. */
async function takenOff(db: DatabaseExecutor, shopId: string, productIds: readonly string[]): Promise<string[]> {
  const idle: string[] = [];
  for (const { productId, configId } of await customizationOff(db, shopId, productIds))
    if (!publicationOpen(await currentPublication(db, shopId, configId))) idle.push(productId);
  return (await customizationOff(db, shopId, idle)).map(({ productId }) => productId);
}

async function readState(db: DatabaseExecutor, scope: IncludedProductsScope, places: number): Promise<State> {
  assertPlaces(places);
  const stored = (
    await sql<{ entry: { products: string[]; chosen: boolean; at: string } | null }>`
      SELECT included_products->${String(places)}::text AS entry FROM merchant_preferences
      WHERE shop_id=${scope.shopId} AND included_products_generation=${scope.installationGeneration}::bigint`.execute(
      db,
    )
  ).rows[0];
  const entry = stored?.entry ?? null;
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
  const state = {
    productIds,
    freedIds: [...deleted, ...off],
    chosen: entry?.chosen ?? false,
    version: entry?.at ?? 'none',
  };
  const outside = (since: string | null) => publishedOutside(db, scope.shopId, products, since);
  let settle: State['settle'] = null;
  if (!state.chosen) {
    if (!entry ? await outside(null) : await outside(entry.at)) settle = 'replace';
    else if (entry && productIds.length < places && (await outside(null))) settle = 'fill';
  }
  return { ...state, settle };
}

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
  await sql`INSERT INTO merchant_preferences(shop_id) VALUES(${scope.shopId}) ON CONFLICT(shop_id) DO NOTHING`.execute(
    tx,
  );
  await sql`UPDATE merchant_preferences SET
      included_products=(CASE WHEN included_products_generation=${generation} THEN included_products ELSE '{}'::jsonb END)||${entry},
      included_products_generation=${generation}, updated_at=clock_timestamp()
    WHERE shop_id=${scope.shopId}`.execute(tx);
  return { productIds: [...productIds], freedIds: [], chosen };
}

async function withBestSellers(db: DatabaseExecutor, scope: IncludedProductsScope, places: number, state: State) {
  const kept = state.settle === 'fill' ? state.productIds : [];
  const added = await bestSellingPublished(db, scope.shopId, { except: kept, limit: places - kept.length });
  return [...kept, ...added.map(({ productId }) => productId)];
}
const answer = ({ productIds, freedIds, chosen }: State): IncludedProducts => ({ productIds, freedIds, chosen });

/** Under the shop's lock. */
async function settle(tx: DatabaseExecutor, scope: IncludedProductsScope, places: number): Promise<IncludedProducts> {
  const state = await readState(tx, scope, places);
  if (!state.settle) return answer(state);
  return store(tx, scope, places, await withBestSellers(tx, scope, places, state), false);
}

export function createIncludedProductsRepository(db: Kysely<Database>) {
  return {
    /** Writes only when the automatic choice is due. */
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
    /** Stores nothing. */
    async upcoming(scope: IncludedProductsScope, places: number, tx: DatabaseExecutor = db): Promise<UpcomingProducts> {
      const state = await readState(tx, scope, places);
      const { version } = state;
      return state.settle
        ? { productIds: await withBestSellers(tx, scope, places, state), freedIds: [], chosen: false, version }
        : { ...answer(state), version };
    },
    /** null: no limit. When every product fits, the owner's choices made before `before` are over, so the next
     * smaller plan asks again; the products stay as an automatic choice. */
    async endChoices(scope: IncludedProductsScope, places: number | null, before: string): Promise<void> {
      const ends = sql`(e.value->>'chosen')::boolean AND (e.value->>'at')::timestamptz<${before}::timestamptz`;
      const over = sql`p.shop_id=${scope.shopId} AND p.included_products_generation=${scope.installationGeneration}::bigint
        AND EXISTS (SELECT 1 FROM jsonb_each(p.included_products) e WHERE ${ends})`;
      if (!(await sql`SELECT 1 FROM merchant_preferences p WHERE ${over}`.execute(db)).rows.length) return;
      await withTransaction(db, async (tx) => {
        if (!(await createTenantRepository(tx).lockActiveAuthorizationScope(scope))) return;
        // A take-off that still runs can be undone, and then its product doesn't fit.
        if (places !== null) {
          const { productIds } = await readState(tx, scope, places);
          if (await inEffectOutside(tx, scope.shopId, productIds)) return;
        }
        await sql`UPDATE merchant_preferences p SET included_products=(SELECT jsonb_object_agg(e.key,
            CASE WHEN ${ends} THEN e.value||'{"chosen":false}' ELSE e.value END) FROM jsonb_each(p.included_products) e)
          WHERE ${over}`.execute(tx);
      });
    },
    published: (shopId: string): Promise<PublishedProduct[]> => bestSellingPublished(db, shopId),
  };
}

/** Caller holds the shop's lock, so two publishes never take the same last place. `gone`: included products that
 * Shopify says no longer exist; their setups are marked deleted when this publish needs the place. */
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

/** Caller holds the shop's lock. `changed`: someone chose or published meanwhile, or a product lost its setup. */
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
