import { type Kysely, sql } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import { PUBLICATION_RECORDED, UNPREPARED_PUBLICATION_LAPSE } from './publication.js';

/** Removes product fields no publication of their product owns (an earlier installation's, or copied by
 * Duplicate): until then it can't be bought. A fence keeps publication and removal apart (publication-flow.md). */

/** Longer than a removal and any late arrival of a timed-out one. */
const FENCE = sql.lit('2 minutes');
/** One product that stays stuck must not have the shop's whole catalog read over and over. */
const REVISIT = sql`least(interval '1 hour' * power(2, least(rereads, 5)), interval '1 day')`;
/** A new product, so also a copy, comes last. */
const WATCH = sql.lit('5 minutes');
/** An intent not prepared this long never will be; the margin covers a preparation under way at the lapse. */
const LAPSED_INTENT = sql`(${sql.lit(UNPREPARED_PUBLICATION_LAPSE)}::interval + interval '5 minutes')`;

export type LeftoverFieldsPage = {
  shopId: string;
  installationGeneration: string;
  shopGid: string;
  after: string | null;
  /** A later round starts at the same place again. */
  rereads: number;
  /** 32 hex digits, as the fields name them. */
  endedGenerations: string[];
  currentGeneration: string;
};
/** `until` is PostgreSQL's own text of the end: it names this fence, so nobody else's is lifted. Null: no fence. */
export type LeftoverFieldsFence = { products: string[]; until: string | null };

export async function leftoverFieldsFencedUntil(
  executor: DatabaseExecutor,
  shopId: string,
  productNumber: string,
): Promise<Date | null> {
  const result = await sql<{ fenced_until: Date }>`SELECT fenced_until FROM leftover_product_fields
    WHERE shop_id=${shopId} AND ${productNumber}=ANY(fenced_products) AND fenced_until>clock_timestamp()`.execute(
    executor,
  );
  return result.rows[0]?.fenced_until ?? null;
}

export function createLeftoverProductFieldsRepository(db: Kysely<Database>) {
  const pageRow = (page: LeftoverFieldsPage) => sql`shop_id=${page.shopId}
    AND installation_generation=${page.installationGeneration}::bigint AND rereads=${page.rereads}
    AND after_cursor IS NOT DISTINCT FROM ${page.after}`;
  const publishedOf = async (executor: DatabaseExecutor, shopId: string, productNumbers: readonly string[]) => {
    const result = await sql<{ product_id: string }>`SELECT c.external_product_id AS product_id FROM product_configs c
      WHERE c.shop_id=${shopId} AND c.external_product_id=ANY(${[...productNumbers]}::text[])
        AND ${PUBLICATION_RECORDED}`.execute(executor);
    return new Set(result.rows.map((row) => row.product_id));
  };
  return {
    /** Shops not fully read come first, then last-page checks; a reinstall or first publication starts a shop. */
    async selectDue(input: { shops: number; excludeShopIds?: readonly string[] }): Promise<LeftoverFieldsPage[]> {
      if (!Number.isInteger(input.shops) || input.shops < 1 || input.shops > 5) throw new RangeError('Invalid budget');
      // The row goes with its installation (a trigger). One inserted just after an uninstall is taken over by the next.
      await sql`INSERT INTO leftover_product_fields (shop_id, installation_generation)
        SELECT s.shop_id, s.current_generation FROM shops s
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        LEFT JOIN leftover_product_fields f ON f.shop_id=s.shop_id AND f.installation_generation=s.current_generation
        WHERE i.deactivated_at IS NULL AND f.shop_id IS NULL AND (s.current_generation>1
          OR EXISTS (SELECT 1 FROM publication_operations o WHERE o.shop_id=s.shop_id))
        ON CONFLICT (shop_id) DO UPDATE SET installation_generation=EXCLUDED.installation_generation,
          next_at=clock_timestamp(), after_cursor=NULL, skipped=false, rereads=0, reread_at=NULL,
          watching=false
          WHERE leftover_product_fields.installation_generation<EXCLUDED.installation_generation`.execute(db);
      await sql`UPDATE leftover_product_fields SET after_cursor=NULL, skipped=false, rereads=rereads+1, reread_at=NULL,
          watching=false, next_at=clock_timestamp() WHERE reread_at<=clock_timestamp()`.execute(db);
      // An empty next_at is due: a worker from before the watch leaves it when it finishes a shop.
      const rows = await sql<{
        shop_id: string;
        generation: string;
        shopify_shop_id: string;
        after_cursor: string | null;
        rereads: number;
        ended: string[];
        current: string;
      }>`SELECT f.shop_id, f.installation_generation::text AS generation, s.shopify_shop_id, f.after_cursor, f.rereads,
          ARRAY(SELECT replace(e.authorization_generation::text,'-','') FROM installation_generations e
            WHERE e.shop_id=f.shop_id AND e.generation<f.installation_generation AND e.deactivated_at IS NOT NULL
            ORDER BY e.generation) AS ended,
          replace(i.authorization_generation::text,'-','') AS current
        FROM leftover_product_fields f JOIN shops s ON s.shop_id=f.shop_id AND s.current_generation=f.installation_generation
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        JOIN shop_credentials k ON k.shop_id=s.shop_id AND k.installation_generation=s.current_generation
        WHERE (f.next_at IS NULL OR f.next_at<=clock_timestamp()) AND (f.fenced_until IS NULL OR f.fenced_until<clock_timestamp())
          AND i.deactivated_at IS NULL AND s.shopify_shop_id IS NOT NULL
          AND k.state IN ('active','refresh-in-progress')
          AND NOT (f.shop_id=ANY(${[...(input.excludeShopIds ?? [])]}::text[]))
        ORDER BY f.watching, f.next_at NULLS FIRST, f.shop_id LIMIT ${input.shops}`.execute(db);
      return rows.rows.map((row) => ({
        shopId: row.shop_id,
        installationGeneration: row.generation,
        shopGid: `gid://shopify/Shop/${row.shopify_shop_id}`,
        after: row.after_cursor,
        rereads: row.rereads,
        endedGenerations: row.ended,
        currentGeneration: row.current,
      }));
    },

    /** Committed before anything is sent, so a crash leaves the fence. Skips open publications, which own their
     * fields, and `copies` ever published. Null when the installation ended or the page moved on. */
    async fence(
      page: LeftoverFieldsPage,
      productNumbers: readonly string[],
      copies: readonly string[] = [],
    ): Promise<LeftoverFieldsFence | null> {
      return withTransaction(db, async (tx) => {
        // The first lock of every publication command and step, so none is between its check and its commit.
        const current = await sql`SELECT 1 FROM shops s
          JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
          WHERE s.shop_id=${page.shopId} AND s.current_generation=${page.installationGeneration}::bigint
            AND i.deactivated_at IS NULL FOR UPDATE OF s`.execute(tx);
        if (!current.rows.length) return null;
        const busy = await sql<{ product_id: string }>`SELECT c.external_product_id AS product_id FROM product_configs c
          WHERE c.shop_id=${page.shopId} AND c.external_product_id=ANY(${[...productNumbers]}::text[]) AND (
            EXISTS (SELECT 1 FROM publication_operations o WHERE o.shop_id=c.shop_id AND o.config_id=c.config_id
              AND o.installation_generation=${page.installationGeneration}::bigint
              AND o.status IN ('requested','acknowledged','observed','activated'))
            OR EXISTS (SELECT 1 FROM m5_current_publication_pointer p WHERE p.shop_id=c.shop_id AND p.config_id=c.config_id
              AND p.installation_generation=${page.installationGeneration}::bigint
              AND p.updated_at>clock_timestamp()-${LAPSED_INTENT}
              AND NOT EXISTS (SELECT 1 FROM publication_operations o WHERE o.shop_id=p.shop_id
                AND o.config_id=p.config_id AND o.operation_id=p.revision_id)))`.execute(tx);
        const kept = new Set([
          ...busy.rows.map((row) => row.product_id),
          ...(await publishedOf(tx, page.shopId, copies)),
        ]);
        const free = productNumbers.filter((number) => !kept.has(number));
        const updated = await sql<{
          until: string | null;
        }>`UPDATE leftover_product_fields SET skipped=skipped OR ${busy.rows.length > 0},
            fenced_products=${free}::text[],
            fenced_until=CASE WHEN ${free.length > 0} THEN clock_timestamp()+${FENCE}::interval END
          WHERE ${pageRow(page)} AND (fenced_until IS NULL OR fenced_until<clock_timestamp())
          RETURNING fenced_until::text AS until`.execute(tx);
        const row = updated.rows[0];
        return row ? { products: free, until: row.until } : null;
      });
    },

    async unpublished(page: LeftoverFieldsPage, productNumbers: readonly string[]): Promise<string[]> {
      const published = await publishedOf(db, page.shopId, productNumbers);
      return productNumbers.filter((number) => !published.has(number));
    },

    /** Shopify no longer accepts the page's cursor. */
    async restart(page: LeftoverFieldsPage): Promise<void> {
      await sql`UPDATE leftover_product_fields SET after_cursor=NULL, watching=false, next_at=clock_timestamp()
        WHERE ${pageRow(page)}`.execute(db);
    },

    /** Only when nothing was sent or Shopify confirmed the removal; never lifts a fence another worker set later. */
    async release(page: LeftoverFieldsPage, { until }: LeftoverFieldsFence): Promise<void> {
      await sql`UPDATE leftover_product_fields SET fenced_products='{}', fenced_until=NULL
        WHERE shop_id=${page.shopId} AND fenced_until=${until}::timestamptz`.execute(db);
    },

    /** The last page is read again and again; after a skipped product all products are also read once more later. */
    async advance(page: LeftoverFieldsPage, next: string | null): Promise<void> {
      await sql`UPDATE leftover_product_fields SET after_cursor=COALESCE(${next}, after_cursor),
          skipped=skipped AND ${next !== null},
          watching=${next === null},
          reread_at=CASE WHEN skipped AND ${next === null}
            THEN COALESCE(reread_at, clock_timestamp()+${REVISIT}) ELSE reread_at END,
          next_at=clock_timestamp()+CASE WHEN ${next === null} THEN ${WATCH}::interval ELSE interval '0' END
        WHERE ${pageRow(page)}`.execute(db);
    },
  };
}
export type LeftoverProductFieldsRepository = ReturnType<typeof createLeftoverProductFieldsRepository>;
