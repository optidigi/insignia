import { createHash } from 'node:crypto';
import { isAcceptedShopifyApiVersion } from '@insignia/application';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { Database, DatabaseExecutor } from '../client/database.js';
import { lockById, payloadUsable, resolveLocked } from './shopify-webhooks.js';
import { canonicalWebhookId, parseWebhookBody } from './webhook-id.js';

/**
 * Product presence in Shopify (#945). A stored setup whose Shopify product was deleted is marked with
 * `shopify_deleted_at`, never removed; live reads skip it. Marks come from the `products/delete` receipt,
 * the worker's presence sweep and a Free publish that found the chosen product gone. A mark is permanent:
 * Shopify never reuses a product id.
 */

/** A setup is checked again this long after the sweep last saw its product. */
const RECHECK_AFTER = sql.lit('7 days');
const PRODUCT_NUMBER = /^[1-9][0-9]{0,19}$/;

export type ProductDeleteOutcome =
  | 'marked'
  | 'unknown_product'
  | 'malformed'
  | 'unsupported_version'
  | 'stale'
  | 'unresolved'
  | 'already_processed'
  | 'expired'
  | 'exhausted'
  | 'not_found';

/** One shop's due setups for one presence read. `productIds` are Shopify product numbers. */
export type ProductPresenceBatch = {
  shopId: string;
  installationGeneration: string;
  /** The tenant's Shop GID; the read applies only when Shopify answers with this shop. */
  shopGid: string;
  productIds: string[];
};

/**
 * Marks the shop's setup for this product number as deleted in Shopify. Idempotent: the first time stays.
 * Writes only the mark, so draft_version, updated_at and the row guards are untouched. False when the shop
 * has no setup for the product.
 */
export async function markShopifyProductDeleted(
  executor: DatabaseExecutor,
  shopId: string,
  productNumber: string,
): Promise<boolean> {
  if (!PRODUCT_NUMBER.test(productNumber)) throw new TypeError('Invalid Shopify product number');
  const result = await sql`UPDATE product_configs SET shopify_deleted_at=coalesce(shopify_deleted_at,clock_timestamp())
    WHERE shop_id=${shopId} AND external_product_id=${productNumber}`.execute(executor);
  return Number(result.numAffectedRows ?? 0) > 0;
}

/** Database-only: whether the shop's setup for this product number is marked as deleted in Shopify. */
export async function isShopifyProductDeleted(
  executor: DatabaseExecutor,
  shopId: string,
  productNumber: string,
): Promise<boolean> {
  if (!PRODUCT_NUMBER.test(productNumber)) return false;
  const result = await sql<{ deleted: boolean }>`SELECT EXISTS (SELECT 1 FROM product_configs
    WHERE shop_id=${shopId} AND external_product_id=${productNumber} AND shopify_deleted_at IS NOT NULL) AS deleted`.execute(
    executor,
  );
  return result.rows[0]?.deleted === true;
}

async function settle(tx: Transaction<Database>, inboxId: string) {
  await sql`UPDATE inbox_messages SET state='processed',last_error_class=NULL WHERE id=${inboxId}::uuid`.execute(tx);
}

/** The exact product number of a signed `products/delete` body, or null when it has none. */
function deletedProduct(payload: Buffer, payloadSha256: string): string | null {
  if (createHash('sha256').update(payload).digest('hex') !== payloadSha256) return null;
  let body: unknown;
  try {
    body = parseWebhookBody(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>).id;
  return canonicalWebhookId(id) ? id : null;
}

export function createProductPresenceRepository(db: Kysely<Database>) {
  return {
    /**
     * Processes one `products/delete` receipt. Only a receipt resolved to the shop's current active
     * installation, with Shopify's exact product id in its signed body, marks that shop's setup. Every
     * other retained receipt (stale, unresolved, malformed, an unsupported version, an unknown product)
     * also ends processed, with no effect: an unprocessed receipt would hold shop erasure.
     */
    async processDeleteInbox(inboxId: string): Promise<ProductDeleteOutcome> {
      return db.transaction().execute(async (tx) => {
        const locked = await lockById(tx, inboxId);
        if (!locked) return 'not_found';
        if (locked.routing.topic !== 'products/delete') throw new TypeError('Inbox is not a products/delete delivery');
        if (!(await payloadUsable(tx, inboxId))) return 'expired';
        if (locked.inbox.state === 'processed') return 'already_processed';
        if (locked.routing.queue_handoff_state === 'exhausted') return 'exhausted';
        const resolved = await resolveLocked(tx, locked);
        if (resolved.resolution === 'expired') return 'expired';
        if (resolved.resolution === 'exhausted') return 'exhausted';
        let outcome: ProductDeleteOutcome;
        if (resolved.resolution !== 'resolved' || !resolved.shopId) {
          outcome = resolved.resolution === 'stale' ? 'stale' : 'unresolved';
        } else if (!isAcceptedShopifyApiVersion(locked.routing.api_version)) {
          // The `products/delete` body (`{"id": <number>}`) is the same at every accepted version.
          outcome = 'unsupported_version';
        } else {
          const product = deletedProduct(locked.inbox.payload, locked.inbox.payload_sha256);
          outcome =
            product === null
              ? 'malformed'
              : (await markShopifyProductDeleted(tx, resolved.shopId, product))
                ? 'marked'
                : 'unknown_product';
        }
        await settle(tx, inboxId);
        return outcome;
      });
    },

    /**
     * Shops with setups due for a presence read, at most `shops` of them, most overdue first, each with at
     * most `products` due setups (never checked first, then the oldest check). Only shops whose current
     * installation is active and whose offline credential is not reauth-required or revoked.
     */
    async selectDue(
      input: { shops?: number; products?: number; excludeShopIds?: readonly string[] } = {},
    ): Promise<ProductPresenceBatch[]> {
      const shops = input.shops ?? 5;
      const products = input.products ?? 100;
      if (!Number.isInteger(shops) || shops < 1 || shops > 5) throw new RangeError('Invalid presence shop budget');
      if (!Number.isInteger(products) || products < 1 || products > 100)
        throw new RangeError('Invalid presence product budget');
      const excluded = [...(input.excludeShopIds ?? [])];
      const due = sql`c.shopify_deleted_at IS NULL AND c.external_product_id ~ '^[1-9][0-9]{0,19}$'
        AND (c.shopify_checked_at IS NULL OR c.shopify_checked_at<clock_timestamp()-${RECHECK_AFTER}::interval)`;
      const candidates = await sql<{ shop_id: string; generation: string; shopify_shop_id: string }>`
        WITH overdue AS (
          SELECT c.shop_id, min(coalesce(c.shopify_checked_at,'-infinity'::timestamptz)) AS oldest
          FROM product_configs c WHERE ${due} AND NOT (c.shop_id=ANY(${excluded}::text[]))
          GROUP BY c.shop_id
        )
        SELECT s.shop_id, s.current_generation::text AS generation, s.shopify_shop_id
        FROM overdue o JOIN shops s ON s.shop_id=o.shop_id
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        JOIN shop_credentials k ON k.shop_id=s.shop_id AND k.installation_generation=s.current_generation
        WHERE i.deactivated_at IS NULL AND s.shopify_shop_id IS NOT NULL
          AND k.state IN ('active','refresh-in-progress')
        ORDER BY o.oldest, s.shop_id LIMIT ${shops}`.execute(db);
      const batches: ProductPresenceBatch[] = [];
      for (const shop of candidates.rows) {
        const rows = await sql<{ product_id: string }>`SELECT c.external_product_id AS product_id
          FROM product_configs c WHERE c.shop_id=${shop.shop_id} AND ${due}
          ORDER BY c.shopify_checked_at NULLS FIRST, c.config_id LIMIT ${products}`.execute(db);
        if (rows.rows.length)
          batches.push({
            shopId: shop.shop_id,
            installationGeneration: shop.generation,
            shopGid: `gid://shopify/Shop/${shop.shopify_shop_id}`,
            productIds: rows.rows.map((row) => row.product_id),
          });
      }
      return batches;
    },

    /**
     * Applies one presence read of a batch: `deleted` setups are marked, `present` ones are checked now.
     * Nothing is written unless the batch's installation is still the shop's current active one.
     */
    async apply(
      batch: ProductPresenceBatch,
      observation: { deleted: readonly string[]; present: readonly string[] },
    ): Promise<'applied' | 'stale'> {
      const asked = new Set(batch.productIds);
      const answered = [...observation.deleted, ...observation.present];
      if (answered.some((id) => !asked.has(id)) || new Set(answered).size !== answered.length)
        throw new TypeError('Presence observation does not match its batch');
      return db.transaction().execute(async (tx) => {
        const current = await sql`SELECT 1 FROM shops s JOIN installation_generations i
          ON i.shop_id=s.shop_id AND i.generation=s.current_generation
          WHERE s.shop_id=${batch.shopId} AND s.current_generation=${batch.installationGeneration}::bigint
            AND i.deactivated_at IS NULL AND 'gid://shopify/Shop/'||s.shopify_shop_id=${batch.shopGid}
          FOR SHARE OF s, i`.execute(tx);
        if (!current.rows.length) return 'stale';
        if (observation.deleted.length)
          await sql`UPDATE product_configs SET shopify_deleted_at=coalesce(shopify_deleted_at,clock_timestamp())
            WHERE shop_id=${batch.shopId} AND external_product_id=ANY(${[...observation.deleted]}::text[])`.execute(tx);
        if (observation.present.length)
          await sql`UPDATE product_configs SET shopify_checked_at=clock_timestamp()
            WHERE shop_id=${batch.shopId} AND external_product_id=ANY(${[...observation.present]}::text[])
              AND shopify_deleted_at IS NULL`.execute(tx);
        return 'applied';
      });
    },
  };
}
export type ProductPresenceRepository = ReturnType<typeof createProductPresenceRepository>;
