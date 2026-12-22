import { type Kysely, sql } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import { UNPREPARED_PUBLICATION_LAPSE } from './publication.js';

/**
 * The Insignia product fields an earlier installation left in Shopify. Shopify keeps them through an uninstall,
 * and until the product is published again they keep it from being bought, even plain. The worker reads the shop's
 * products page by page and removes them; this repository holds how far it is, which generations are over, and the
 * fence that keeps a publication and a removal apart (publication-flow.md).
 */

/** Longer than a removal and any late arrival of a timed-out one. */
const FENCE = sql.lit('2 minutes');
/** Products with an open publication are looked at again after this. */
const REVISIT = sql.lit('1 hour');
/** An intent not prepared this long never will be; the margin covers a preparation under way at the lapse. */
const LAPSED_INTENT = sql`(${sql.lit(UNPREPARED_PUBLICATION_LAPSE)}::interval + interval '5 minutes')`;

export type LeftoverFieldsPage = {
  shopId: string;
  installationGeneration: string;
  shopGid: string;
  /** Where the page starts; null for the first products. */
  after: string | null;
  /** The generations (32 hex digits, as the fields name them) of this shop's earlier, ended installations. */
  endedGenerations: string[];
};

/** Until when a removal may still touch this product's fields; null when a publication may be recorded. */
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
  /** The page's row, still at the page's installation and place; null when anything moved on. */
  const pageRow = (page: LeftoverFieldsPage) => sql`shop_id=${page.shopId}
    AND installation_generation=${page.installationGeneration}::bigint AND after_cursor IS NOT DISTINCT FROM ${page.after}`;
  return {
    /** The next page of each shop that is due, at most `shops`. Starts a shop's removal after a reinstall. */
    async selectDue(input: { shops: number; excludeShopIds?: readonly string[] }): Promise<LeftoverFieldsPage[]> {
      if (!Number.isInteger(input.shops) || input.shops < 1 || input.shops > 5) throw new RangeError('Invalid budget');
      await sql`DELETE FROM leftover_product_fields f USING shops s, installation_generations i
        WHERE s.shop_id=f.shop_id AND i.shop_id=s.shop_id AND i.generation=s.current_generation
          AND i.deactivated_at IS NOT NULL AND (f.fenced_until IS NULL OR f.fenced_until<clock_timestamp())`.execute(
        db,
      );
      // A new installation starts over. The fence is about the products, so it outlives the installation.
      await sql`INSERT INTO leftover_product_fields (shop_id, installation_generation)
        SELECT s.shop_id, s.current_generation FROM shops s
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        LEFT JOIN leftover_product_fields f ON f.shop_id=s.shop_id AND f.installation_generation=s.current_generation
        WHERE i.deactivated_at IS NULL AND s.current_generation>1 AND f.shop_id IS NULL
        ON CONFLICT (shop_id) DO UPDATE SET installation_generation=EXCLUDED.installation_generation,
          next_at=clock_timestamp(), after_cursor=NULL, skipped=false
          WHERE leftover_product_fields.installation_generation<EXCLUDED.installation_generation`.execute(db);
      const rows = await sql<{
        shop_id: string;
        generation: string;
        shopify_shop_id: string;
        after_cursor: string | null;
        ended: string[];
      }>`SELECT f.shop_id, f.installation_generation::text AS generation, s.shopify_shop_id, f.after_cursor,
          ARRAY(SELECT replace(e.authorization_generation::text,'-','') FROM installation_generations e
            WHERE e.shop_id=f.shop_id AND e.generation<f.installation_generation AND e.deactivated_at IS NOT NULL
            ORDER BY e.generation) AS ended
        FROM leftover_product_fields f JOIN shops s ON s.shop_id=f.shop_id AND s.current_generation=f.installation_generation
        JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
        JOIN shop_credentials k ON k.shop_id=s.shop_id AND k.installation_generation=s.current_generation
        WHERE f.next_at<=clock_timestamp() AND (f.fenced_until IS NULL OR f.fenced_until<clock_timestamp())
          AND i.deactivated_at IS NULL AND s.shopify_shop_id IS NOT NULL
          AND k.state IN ('active','refresh-in-progress')
          AND NOT (f.shop_id=ANY(${[...(input.excludeShopIds ?? [])]}::text[]))
        ORDER BY f.next_at, f.shop_id LIMIT ${input.shops}`.execute(db);
      return rows.rows.map((row) => ({
        shopId: row.shop_id,
        installationGeneration: row.generation,
        shopGid: `gid://shopify/Shop/${row.shopify_shop_id}`,
        after: row.after_cursor,
        endedGenerations: row.ended,
      }));
    },

    /**
     * Fences the products whose fields may be removed now, and returns them: not one with an open publication or an
     * unresolved hold, whose fields that publication owns. Null when the installation ended or the page moved on.
     * Committed before anything is sent, so a crash during the removal leaves the fence in place.
     */
    async fence(page: LeftoverFieldsPage, productNumbers: readonly string[]): Promise<string[] | null> {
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
                AND o.config_id=p.config_id AND o.operation_id=p.revision_id))
            OR EXISTS (SELECT 1 FROM m5_activation_state a WHERE a.shop_id=c.shop_id AND a.config_id=c.config_id
              AND a.hold IS NOT NULL AND a.kind NOT IN ('RESTORED','RESOLVED','ABANDON_RESTORED')))`.execute(tx);
        const free = productNumbers.filter((number) => !busy.rows.some((row) => row.product_id === number));
        const updated = await sql`UPDATE leftover_product_fields SET skipped=skipped OR ${busy.rows.length > 0},
            fenced_products=${free}::text[],
            fenced_until=CASE WHEN ${free.length > 0} THEN clock_timestamp()+${FENCE}::interval END
          WHERE ${pageRow(page)} AND (fenced_until IS NULL OR fenced_until<clock_timestamp())`.execute(tx);
        return updated.numAffectedRows === 1n ? free : null;
      });
    },

    /** Lifts the page's fence: nothing was sent, or Shopify confirmed the removal. */
    async release(page: LeftoverFieldsPage): Promise<void> {
      await sql`UPDATE leftover_product_fields SET fenced_products='{}', fenced_until=NULL WHERE ${pageRow(page)}`.execute(
        db,
      );
    },

    /** Finishes a page. After the last one the shop is done, or starts once more later when a product was skipped. */
    async advance(page: LeftoverFieldsPage, next: string | null): Promise<void> {
      await sql`UPDATE leftover_product_fields SET after_cursor=${next}, skipped=skipped AND ${next !== null},
          next_at=CASE WHEN ${next !== null} THEN clock_timestamp()
            WHEN skipped THEN clock_timestamp()+${REVISIT}::interval END
        WHERE ${pageRow(page)}`.execute(db);
    },
  };
}
export type LeftoverProductFieldsRepository = ReturnType<typeof createLeftoverProductFieldsRepository>;
