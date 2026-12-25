import { sql } from 'kysely';
import type { DatabaseExecutor } from '../client/database.js';
import { currentPublication, publicationOpen } from './current-publication.js';

export type ConfigSummaryRecord = {
  productId: string;
  draft: unknown;
  draftVersion: string;
  published: boolean;
  /** The published setup still applies in the store, also when `published` is false: see `inEffect`. */
  inEffect: boolean;
  /** What buyers see now, only when the draft was saved again after it was published; otherwise null. */
  publishedPresentation: unknown;
};

/** The effective activation is current for the installation and its observed projection matches. */
const liveProjection = sql`(p.operation_id IS NOT NULL AND p.status='activated' AND p.installation_generation=s.current_generation
       AND p.revision_id=c.effective_revision_id AND publication_is_live(c.shop_id,c.config_id,p.operation_sequence,c.publication_sequence)
       AND p.observed_projection=p.expected_projection AND p.observed_projection_digest=p.expected_projection_digest)`;
/** The one definition of "published". A product whose customization was taken off (`optional`) is not published. */
const publishedProjection = sql`(${liveProjection} AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional')`;
/** Wider than "published": this installation's effective publication still requires customization, so its fields are on
 * the Shopify product. After a later publish ended without going live, buyers can't order while this still holds. A
 * setup is removable only when it doesn't. */
const inEffect = sql`((p.operation_id IS NOT NULL AND p.installation_generation=s.current_generation
       AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional') IS TRUE)`;
const configsWithPublication = sql`FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id
    LEFT JOIN publication_operations p ON p.shop_id=c.shop_id AND p.config_id=c.config_id AND p.operation_id=c.effective_operation_id`;

/** A setup the merchant removed: its row stays for the orders and revisions that refer to it, its draft is the blank
 * one a new setup starts with. Every reader below treats one that isn't in effect as no setup. */
const removedSetup = sql`(NOT ${inEffect} AND NOT (c.draft_value ? 'selectedSetup')
       AND c.draft_value->'methods'='[]'::jsonb AND c.draft_value->'placements'='[]'::jsonb) IS TRUE`;

/** Database-only: whether this product's publication is in effect, so its setup can't be removed. */
export async function isConfigInEffect(db: DatabaseExecutor, shopId: string, configId: string): Promise<boolean> {
  const result = await sql<{ in_effect: boolean }>`
    SELECT ${inEffect} AS in_effect ${configsWithPublication}
    WHERE c.shop_id=${shopId} AND c.config_id=${configId}
  `.execute(db);
  return result.rows[0]?.in_effect === true;
}
/** Those of these products that were published in this installation and no longer sell with customization. A publish or
 * take-off may still be unfinished: see `publicationOpen`. */
export async function customizationOff(
  db: DatabaseExecutor,
  shopId: string,
  productIds: readonly string[],
): Promise<{ productId: string; configId: string }[]> {
  if (!productIds.length) return [];
  const result = await sql<{ productId: string; configId: string }>`
    SELECT c.external_product_id AS "productId", c.config_id AS "configId" ${configsWithPublication}
    WHERE c.shop_id=${shopId} AND c.external_product_id=ANY(${[...productIds]}::text[]) AND NOT ${inEffect}
      AND EXISTS (SELECT 1 FROM publication_operations before WHERE before.shop_id=c.shop_id
        AND before.config_id=c.config_id AND before.installation_generation=s.current_generation)`.execute(db);
  return result.rows;
}
/** Those of these products whose customization is certainly off: the live publication is `optional`, and nothing of a
 * publish or take-off is unfinished. Read again at the end, for a publish that finished in between. */
export async function certainlyOff(
  db: DatabaseExecutor,
  shopId: string,
  productIds: readonly string[],
): Promise<string[]> {
  const read = async (ids: readonly string[]) =>
    ids.length
      ? (
          await sql<{ productId: string; configId: string }>`
            SELECT c.external_product_id AS "productId", c.config_id AS "configId" ${configsWithPublication}
            WHERE c.shop_id=${shopId} AND c.external_product_id=ANY(${[...ids]}::text[])
              AND ${liveProjection} AND p.expected_projection->>'mode'='optional'`.execute(db)
        ).rows
      : [];
  const idle: string[] = [];
  for (const { productId, configId } of await read(productIds))
    if (!publicationOpen(await currentPublication(db, shopId, configId))) idle.push(productId);
  return (await read(idle)).map(({ productId }) => productId);
}
/** Database-only: whether any product of the tenant is published. No provider call, no catalog read. A product
 * marked as deleted in Shopify (#945) does not count. */
export async function hasPublishedConfig(db: DatabaseExecutor, shopId: string): Promise<boolean> {
  const result = await sql<{ published: boolean }>`
    SELECT EXISTS (SELECT 1 ${configsWithPublication}
      WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL AND ${publishedProjection}) AS published
  `.execute(db);
  return result.rows[0]?.published === true;
}
/** Database-only: when this installation first had a customizable product live, whatever was published or taken off
 * since; publishing again never moves it. Null before that. */
export async function firstPublishedAt(db: DatabaseExecutor, shopId: string): Promise<string | null> {
  const result = await sql<{ at: Date | null }>`
    SELECT min(p.activated_at) AS at FROM publication_operations p JOIN shops s ON s.shop_id=p.shop_id
    WHERE p.shop_id=${shopId} AND p.installation_generation=s.current_generation
      AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional'
  `.execute(db);
  return result.rows[0]?.at?.toISOString() ?? null;
}
/** The same rows as `configsWithPublication` for a shop's published products, looked up one by one by key inside the one
 * query. As a plain join PostgreSQL can compare every setup with every publication of a shop: 4 seconds for 800
 * products, against 50 milliseconds this way. */
const publishedConfigs = sql`FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id
    CROSS JOIN LATERAL (SELECT operation_id,status,installation_generation,revision_id,operation_sequence,
        observed_projection,expected_projection,observed_projection_digest,expected_projection_digest
      FROM publication_operations o
      WHERE o.shop_id=c.shop_id AND o.config_id=c.config_id AND o.operation_id=c.effective_operation_id OFFSET 0) p`;
/** Database-only: whether a product outside `productIds` is published; with `since`, only one published after it. */
export async function publishedOutside(
  db: DatabaseExecutor,
  shopId: string,
  productIds: readonly string[],
  since: string | null,
): Promise<boolean> {
  const result = await sql<{ found: boolean }>`
    SELECT EXISTS (SELECT 1 ${publishedConfigs}
      WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL AND c.external_product_id<>ALL(${[...productIds]}::text[])
        AND ${publishedProjection} ${
          since === null
            ? sql``
            : sql`AND (SELECT r.created_at FROM config_revisions r
                WHERE r.shop_id=c.shop_id AND r.revision_id=c.effective_revision_id)>${since}::timestamptz`
        }) AS found
  `.execute(db);
  return result.rows[0]?.found === true;
}
/** Database-only: whether a product outside `productIds` is still in effect, also while its take-off runs. */
export async function inEffectOutside(
  db: DatabaseExecutor,
  shopId: string,
  productIds: readonly string[],
): Promise<boolean> {
  const result = await sql<{ found: boolean }>`
    SELECT EXISTS (SELECT 1 ${publishedConfigs} WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL
      AND c.external_product_id<>ALL(${[...productIds]}::text[]) AND ${inEffect}) AS found
  `.execute(db);
  return result.rows[0]?.found === true;
}
/** A published product with its orders of the last 30 days. */
export type PublishedProduct = { productId: string; orders: number };
/**
 * Database-only, one query for any number of products: published products, best sellers first. Most orders in the last
 * 30 days (test orders count, cancelled ones don't), then most items, then published first, then product number.
 * Without a limit all of them.
 */
export async function bestSellingPublished(
  db: DatabaseExecutor,
  shopId: string,
  input: { except?: readonly string[]; limit?: number } = {},
): Promise<PublishedProduct[]> {
  const rows = await sql<{ product_id: string; orders: number }>`
    WITH sold AS (
      SELECT replace(l.product_id,'gid://shopify/Product/','') AS product_id,
        count(DISTINCT l.purchase_id) AS orders, sum(l.quantity) AS items
      FROM purchase_orders o JOIN purchase_lines l ON l.purchase_id=o.purchase_id
      WHERE o.shop_id=${shopId} AND o.order_created_at>clock_timestamp()-interval '30 days'
        AND (SELECT x.cancelled_at FROM purchase_observations x WHERE x.purchase_id=o.purchase_id
          ORDER BY x.source_updated_at DESC,x.observed_at DESC,x.observation_id DESC LIMIT 1) IS NULL
      GROUP BY 1
    ), first_published AS (
      SELECT config_id, min(created_at) AS at FROM config_revisions WHERE shop_id=${shopId} GROUP BY config_id
    )
    SELECT c.external_product_id AS product_id, coalesce(sold.orders,0)::int AS orders ${publishedConfigs}
    LEFT JOIN sold ON sold.product_id=c.external_product_id
    LEFT JOIN first_published f ON f.config_id=c.config_id
    WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL AND c.external_product_id<>ALL(${[...(input.except ?? [])]}::text[])
      AND ${publishedProjection}
    ORDER BY coalesce(sold.orders,0) DESC, coalesce(sold.items,0) DESC, f.at,
      length(c.external_product_id), c.external_product_id
    LIMIT ${input.limit ?? null}
  `.execute(db);
  return rows.rows.map((row) => ({ productId: row.product_id, orders: row.orders }));
}
/** Database-only: which of these products have a setup and aren't marked deleted in Shopify. */
export async function configuredAmong(
  db: DatabaseExecutor,
  shopId: string,
  productIds: readonly string[],
): Promise<string[]> {
  const rows = await sql<{ product_id: string }>`
    SELECT c.external_product_id AS product_id ${configsWithPublication}
    WHERE c.shop_id=${shopId} AND c.external_product_id=ANY(${[...productIds]}::text[])
      AND c.shopify_deleted_at IS NULL AND NOT ${removedSetup}
  `.execute(db);
  return rows.rows.map((row) => row.product_id);
}
/**
 * Database-only: product numbers of the tenant's setups, newest setup first. `after` is the last product number of
 * the previous page. A product marked as deleted in Shopify (#945) and a removed setup are left out.
 */
export async function listConfiguredProducts(
  db: DatabaseExecutor,
  shopId: string,
  input: { state?: 'draft' | 'published'; after: string | null; limit: number },
): Promise<string[]> {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 101)
    throw new Error('Invalid configured product page');
  const rows = await sql<{ product_id: string }>`
    SELECT c.external_product_id AS product_id ${configsWithPublication}
    WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL AND NOT ${removedSetup}
      ${input.state ? sql`AND ${publishedProjection} IS ${input.state === 'published' ? sql`TRUE` : sql`NOT TRUE`}` : sql``}
      ${
        input.after === null
          ? sql``
          : sql`AND (c.created_at,c.external_product_id) < (SELECT a.created_at,a.external_product_id
              FROM product_configs a WHERE a.shop_id=${shopId} AND a.external_product_id=${input.after})`
      }
    ORDER BY c.created_at DESC, c.external_product_id DESC LIMIT ${input.limit}
  `.execute(db);
  return rows.rows.map((row) => row.product_id);
}
/** One bounded query for a page of products; no per-product database/provider reads. No row: no setup. */
export async function readConfigSummaries(
  db: DatabaseExecutor,
  shopId: string,
  productIds: readonly string[],
): Promise<ConfigSummaryRecord[]> {
  if (productIds.length > 100 || productIds.some((id) => !/^[1-9][0-9]{0,24}$/.test(id)))
    throw new Error('Invalid product summary identities');
  if (!productIds.length) return [];
  const rows = await sql<{
    product_id: string;
    draft_value: unknown;
    draft_version: string;
    published: boolean;
    in_effect: boolean;
    published_presentation: unknown;
  }>`
    SELECT c.external_product_id AS product_id, c.draft_value, c.draft_version::text, ${publishedProjection} AS published, ${inEffect} AS in_effect,
      CASE WHEN ${publishedProjection} AND r.source_draft_version IS DISTINCT FROM c.draft_version
        THEN r.presentation_value END AS published_presentation
    ${configsWithPublication}
    LEFT JOIN config_revision_presentation r ON r.shop_id=c.shop_id AND r.revision_id=c.effective_revision_id
    WHERE c.shop_id=${shopId} AND c.external_product_id IN (${sql.join(productIds)}) AND NOT ${removedSetup}
  `.execute(db);
  return rows.rows.map((row) => ({
    productId: row.product_id,
    draft: row.draft_value,
    draftVersion: row.draft_version,
    published: row.published === true,
    inEffect: row.in_effect,
    publishedPresentation: row.published_presentation,
  }));
}
