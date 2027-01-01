import { sql } from 'kysely';
import type { DatabaseExecutor } from '../client/database.js';
import { currentPublication, publicationOpen } from './current-publication.js';

export type ConfigSummaryRecord = {
  productId: string;
  draft: unknown;
  draftVersion: string;
  published: boolean;
  /** Also true when `published` is false: see the `inEffect` query. */
  inEffect: boolean;
  /** Only when the draft was saved again after publishing; otherwise null. */
  publishedPresentation: unknown;
};

const liveProjection = sql`(p.operation_id IS NOT NULL AND p.status='activated' AND p.installation_generation=s.current_generation
       AND p.revision_id=c.effective_revision_id AND publication_is_live(c.shop_id,c.config_id,p.operation_sequence,c.publication_sequence)
       AND p.observed_projection=p.expected_projection AND p.observed_projection_digest=p.expected_projection_digest)`;
/** The one definition of "published"; a taken-off (`optional`) product is not. */
const publishedProjection = sql`(${liveProjection} AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional')`;
/** Wider than published: the effective publication still requires customization, so its fields are on the product,
 * also after a publish that ended without going live. Only a setup not in effect is removable. */
const inEffect = sql`((p.operation_id IS NOT NULL AND p.installation_generation=s.current_generation
       AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional') IS TRUE)`;
const configsWithPublication = sql`FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id
    LEFT JOIN publication_operations p ON p.shop_id=c.shop_id AND p.config_id=c.config_id AND p.operation_id=c.effective_operation_id`;

/** A removed setup keeps its row (orders and revisions refer to it) with a blank draft. Readers treat one that
 * isn't in effect as no setup. */
const removedSetup = sql`(NOT ${inEffect} AND NOT (c.draft_value ? 'selectedSetup')
       AND c.draft_value->'methods'='[]'::jsonb AND c.draft_value->'placements'='[]'::jsonb) IS TRUE`;

export async function isConfigInEffect(db: DatabaseExecutor, shopId: string, configId: string): Promise<boolean> {
  const result = await sql<{ in_effect: boolean }>`
    SELECT ${inEffect} AS in_effect ${configsWithPublication}
    WHERE c.shop_id=${shopId} AND c.config_id=${configId}
  `.execute(db);
  return result.rows[0]?.in_effect === true;
}
/** A publish or take-off may still be unfinished: see `publicationOpen`. */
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
/** Reads again at the end, for a publish that finished in between. */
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
export async function hasPublishedConfig(db: DatabaseExecutor, shopId: string): Promise<boolean> {
  const result = await sql<{ published: boolean }>`
    SELECT EXISTS (SELECT 1 ${configsWithPublication}
      WHERE c.shop_id=${shopId} AND c.shopify_deleted_at IS NULL AND ${publishedProjection}) AS published
  `.execute(db);
  return result.rows[0]?.published === true;
}
/** Publishing again never moves it. */
export async function firstPublishedAt(db: DatabaseExecutor, shopId: string): Promise<string | null> {
  const result = await sql<{ at: Date | null }>`
    SELECT min(p.activated_at) AS at FROM publication_operations p JOIN shops s ON s.shop_id=p.shop_id
    WHERE p.shop_id=${shopId} AND p.installation_generation=s.current_generation
      AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional'
  `.execute(db);
  return result.rows[0]?.at?.toISOString() ?? null;
}
/** Of this setup, also before a reinstall. */
export async function publishedBefore(
  db: DatabaseExecutor,
  shopId: string,
  configId: string,
  revisionId: string,
): Promise<boolean> {
  const result = await sql<{ found: boolean }>`
    SELECT EXISTS (SELECT 1 FROM publication_operations p
      WHERE p.shop_id=${shopId} AND p.config_id=${configId} AND p.revision_id<>${revisionId}
        AND p.activated_at IS NOT NULL AND p.expected_projection->>'mode' IS DISTINCT FROM 'optional') AS found
  `.execute(db);
  return result.rows[0]?.found === true;
}
/** Looked up by key one by one: a plain join can compare every setup with every publication (4 s against 50 ms
 * at 800 products). */
const publishedConfigs = sql`FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id
    CROSS JOIN LATERAL (SELECT operation_id,status,installation_generation,revision_id,operation_sequence,
        observed_projection,expected_projection,observed_projection_digest,expected_projection_digest
      FROM publication_operations o
      WHERE o.shop_id=c.shop_id AND o.config_id=c.config_id AND o.operation_id=c.effective_operation_id OFFSET 0) p`;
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
export type PublishedProduct = { productId: string; orders: number };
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
/** No row: no setup. */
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
