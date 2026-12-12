import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';
export type PurchaseDiscoveryClaim = {
  shopId: string;
  installationGeneration: string;
  since: string;
  until: string;
  cursor: string | null;
  claimToken: string;
};
/** An order discovery skipped after it failed to read the same way on repeated attempts. */
export type PurchaseDiscoverySkip = {
  orderId: string;
  /** The order version the discovery page listed. */
  updatedAt: string;
  failureKind: 'invalid_provider_shape' | 'incomplete_order' | 'order_unavailable' | 'provider_order_error';
};
/** A skipped order due for another read. */
export type PurchaseDiscoverySkipRetry = {
  shopId: string;
  installationGeneration: string;
  orderId: string;
  updatedAt: string;
};
const SKIP_FAILURE_KINDS = new Set([
  'invalid_provider_shape',
  'incomplete_order',
  'order_unavailable',
  'provider_order_error',
]);
function assertDiscoverySkips(skipped: readonly PurchaseDiscoverySkip[]): void {
  if (
    skipped.length > 20 ||
    skipped.some(
      (skip) =>
        !/^gid:\/\/shopify\/Order\/[1-9][0-9]{0,19}$/.test(skip.orderId) ||
        !Number.isFinite(Date.parse(skip.updatedAt)) ||
        !SKIP_FAILURE_KINDS.has(skip.failureKind),
    )
  )
    throw new Error('INVALID_DISCOVERY_SKIP');
}
export function assertPurchaseDiscoveryBudget(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('INVALID_DISCOVERY_BUDGET');
}
/** Fixed windows survive page retries. Provider errors never change watermarks. */
export function createPurchaseCursorRepository(db: Kysely<Database>) {
  return {
    async claimPurchaseDiscovery(limit = 5, visitedShops: readonly string[] = []): Promise<PurchaseDiscoveryClaim[]> {
      assertPurchaseDiscoveryBudget(limit);
      return db.transaction().execute(async (tx) => {
        await sql`INSERT INTO purchase_reconciliation_cursors(shop_id,installation_generation)
      SELECT s.shop_id,s.current_generation FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
      JOIN shop_credentials c ON c.shop_id=s.shop_id AND c.installation_generation=s.current_generation
      WHERE i.deactivated_at IS NULL AND c.state IN ('active','refresh-in-progress') AND 'read_orders'=ANY(string_to_array(c.scopes,','))
      AND NOT (s.shop_id=ANY(${visitedShops}::text[]))
      AND NOT EXISTS(SELECT 1 FROM purchase_reconciliation_cursors p WHERE p.shop_id=s.shop_id AND p.installation_generation=s.current_generation)
      ORDER BY s.shop_id LIMIT ${limit} ON CONFLICT DO NOTHING`.execute(tx);
        const rows = await sql<{
          shop_id: string;
          installation_generation: string;
        }>`SELECT p.shop_id,p.installation_generation::text FROM purchase_reconciliation_cursors p
      JOIN shops s ON s.shop_id=p.shop_id AND s.current_generation=p.installation_generation
      JOIN installation_generations i ON i.shop_id=p.shop_id AND i.generation=p.installation_generation
      JOIN shop_credentials c ON c.shop_id=p.shop_id AND c.installation_generation=p.installation_generation
      WHERE i.deactivated_at IS NULL AND c.state IN ('active','refresh-in-progress') AND 'read_orders'=ANY(string_to_array(c.scopes,','))
       AND p.next_attempt_at<=clock_timestamp() AND (p.claim_until IS NULL OR p.claim_until<=clock_timestamp())
       AND NOT (p.shop_id=ANY(${visitedShops}::text[]))
      ORDER BY p.next_attempt_at,p.shop_id LIMIT ${limit} FOR UPDATE OF p SKIP LOCKED`.execute(tx);
        const claims: PurchaseDiscoveryClaim[] = [];
        for (const row of rows.rows) {
          const token = randomUUID();
          const result = await sql<{
            since: Date;
            until: Date;
            page_cursor: string | null;
          }>`UPDATE purchase_reconciliation_cursors
       SET window_since=COALESCE(window_since,date_trunc('milliseconds',GREATEST(watermark-interval '5 minutes',clock_timestamp()-interval '60 days'))),
           window_until=COALESCE(window_until,date_trunc('milliseconds',clock_timestamp())), claim_token=${token}::uuid,claim_until=clock_timestamp()+interval '10 minutes'
       WHERE shop_id=${row.shop_id} AND installation_generation=${row.installation_generation}::bigint
       RETURNING window_since AS since,window_until AS until,page_cursor`.execute(tx);
          const window = result.rows[0]!;
          claims.push({
            shopId: row.shop_id,
            installationGeneration: row.installation_generation,
            since: window.since.toISOString(),
            until: window.until.toISOString(),
            cursor: window.page_cursor,
            claimToken: token,
          });
        }
        return claims;
      });
    },
    /**
     * Advances the window. Orders the page skipped are recorded in the same transaction, so a skip
     * row exists exactly when the watermark can pass the order.
     */
    async completePurchaseDiscovery(
      input: PurchaseDiscoveryClaim & { nextCursor: string | null; skipped?: readonly PurchaseDiscoverySkip[] },
    ) {
      if (
        input.nextCursor !== null &&
        (!input.nextCursor || input.nextCursor.length > 1024 || input.nextCursor === input.cursor)
      )
        throw new Error('INVALID_DISCOVERY_CURSOR');
      const skipped = input.skipped ?? [];
      assertDiscoverySkips(skipped);
      await db.transaction().execute(async (tx) => {
        const result = await sql`UPDATE purchase_reconciliation_cursors p SET
      watermark=CASE WHEN ${input.nextCursor}::text IS NULL THEN window_until ELSE watermark END,
      window_since=CASE WHEN ${input.nextCursor}::text IS NULL THEN NULL ELSE window_since END,
      window_until=CASE WHEN ${input.nextCursor}::text IS NULL THEN NULL ELSE window_until END,
      page_cursor=${input.nextCursor},claim_token=NULL,claim_until=NULL,last_error_class=NULL,
      next_attempt_at=clock_timestamp()+CASE WHEN ${input.nextCursor}::text IS NULL THEN interval '5 minutes' ELSE interval '0 seconds' END
      WHERE p.shop_id=${input.shopId} AND p.installation_generation=${input.installationGeneration}::bigint AND p.claim_token=${input.claimToken}::uuid
       AND p.claim_until>clock_timestamp() AND p.window_since=${input.since}::timestamptz AND p.window_until=${input.until}::timestamptz
       AND p.page_cursor IS NOT DISTINCT FROM ${input.cursor}::text
       AND EXISTS(SELECT 1 FROM shops s JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
         JOIN shop_credentials c ON c.shop_id=s.shop_id AND c.installation_generation=s.current_generation
         WHERE s.shop_id=p.shop_id AND s.current_generation=p.installation_generation AND i.deactivated_at IS NULL
          AND c.state IN ('active','refresh-in-progress') AND 'read_orders'=ANY(string_to_array(c.scopes,',')))
      RETURNING p.shop_id`.execute(tx);
        if (!result.rows.length) throw new Error('STALE_DISCOVERY_CLAIM');
        for (const skip of skipped)
          await sql`INSERT INTO purchase_discovery_skips(shop_id,installation_generation,order_id,order_updated_at,failure_kind)
        VALUES(${input.shopId},${input.installationGeneration}::bigint,${skip.orderId},${skip.updatedAt}::timestamptz,${skip.failureKind})
        ON CONFLICT(shop_id,installation_generation,order_id,order_updated_at) DO UPDATE
        SET failure_kind=EXCLUDED.failure_kind,last_attempt_at=clock_timestamp(),resolved_at=NULL`.execute(tx);
      });
    },
    /**
     * Claims at most `limit` unresolved skips of current, readable installations whose last read
     * was over an hour ago, and marks this attempt. Another worker does not claim them for an hour.
     * Retries stop a week after the skip; the row stays unresolved for review.
     */
    async claimPurchaseDiscoverySkips(limit = 5): Promise<PurchaseDiscoverySkipRetry[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('INVALID_DISCOVERY_BUDGET');
      const result = await sql<{
        shop_id: string;
        installation_generation: string;
        order_id: string;
        order_updated_at: Date;
      }>`WITH due AS (
        SELECT k.shop_id,k.installation_generation,k.order_id,k.order_updated_at FROM purchase_discovery_skips k
        JOIN shops s ON s.shop_id=k.shop_id AND s.current_generation=k.installation_generation
        JOIN installation_generations i ON i.shop_id=k.shop_id AND i.generation=k.installation_generation
        JOIN shop_credentials c ON c.shop_id=k.shop_id AND c.installation_generation=k.installation_generation
        WHERE k.resolved_at IS NULL AND k.last_attempt_at<=clock_timestamp()-interval '1 hour'
         AND k.skipped_at>clock_timestamp()-interval '7 days'
         AND i.deactivated_at IS NULL AND c.state IN ('active','refresh-in-progress') AND 'read_orders'=ANY(string_to_array(c.scopes,','))
        ORDER BY k.last_attempt_at LIMIT ${limit} FOR UPDATE OF k SKIP LOCKED)
      UPDATE purchase_discovery_skips k SET last_attempt_at=clock_timestamp() FROM due
      WHERE k.shop_id=due.shop_id AND k.installation_generation=due.installation_generation
       AND k.order_id=due.order_id AND k.order_updated_at=due.order_updated_at
      RETURNING k.shop_id,k.installation_generation::text,k.order_id,k.order_updated_at`.execute(db);
      return result.rows.map((row) => ({
        shopId: row.shop_id,
        installationGeneration: row.installation_generation,
        orderId: row.order_id,
        updatedAt: row.order_updated_at.toISOString(),
      }));
    },
    /** A later read of a skipped order succeeded and its facts are stored. */
    async resolvePurchaseDiscoverySkip(input: PurchaseDiscoverySkipRetry) {
      await sql`UPDATE purchase_discovery_skips SET resolved_at=clock_timestamp()
      WHERE shop_id=${input.shopId} AND installation_generation=${input.installationGeneration}::bigint
       AND order_id=${input.orderId} AND order_updated_at=${input.updatedAt}::timestamptz AND resolved_at IS NULL`.execute(
        db,
      );
    },
    async failPurchaseDiscovery(input: PurchaseDiscoveryClaim) {
      await sql`UPDATE purchase_reconciliation_cursors SET claim_token=NULL,claim_until=NULL,last_error_class='PURCHASE_DISCOVERY_UNAVAILABLE',next_attempt_at=clock_timestamp()+interval '5 minutes'
      WHERE shop_id=${input.shopId} AND installation_generation=${input.installationGeneration}::bigint AND claim_token=${input.claimToken}::uuid`.execute(
        db,
      );
    },
  };
}
