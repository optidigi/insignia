import type { UninstallReason } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';

type EndedInstallation = { shopId: string; generation: string };

export function createUninstallReasonRepository(db: Kysely<Database>) {
  return {
    /**
     * Claims an uninstall of the last 30 days whose reason isn't known: right after it, and then every 6 hours. An
     * erased store can't be asked about. `plan_checked_at` has no other use once an installation ended. The first
     * uninstall after `since` is this one.
     */
    async claim(): Promise<(EndedInstallation & { shopGid: string; since: string }) | null> {
      const claimed = await sql<{ shop_id: string; generation: string; shopify_shop_id: string; since: Date }>`
        UPDATE installation_generations i SET plan_checked_at=clock_timestamp() FROM shops s
        WHERE s.shop_id=i.shop_id AND (i.shop_id, i.generation)=(
          SELECT c.shop_id, c.generation FROM installation_generations c JOIN shops t ON t.shop_id=c.shop_id
          WHERE c.deactivated_at>clock_timestamp()-interval '30 days' AND c.uninstall_reason IS NULL
            AND t.shopify_shop_id IS NOT NULL
            AND (c.plan_checked_at IS NULL
              OR c.plan_checked_at<greatest(c.deactivated_at, clock_timestamp()-interval '6 hours'))
            AND NOT EXISTS (SELECT 1 FROM shop_privacy_fences f
              WHERE f.shop_id=c.shop_id AND f.installation_generation=c.generation)
          ORDER BY c.plan_checked_at NULLS FIRST, c.shop_id, c.generation LIMIT 1 FOR NO KEY UPDATE OF c SKIP LOCKED)
        RETURNING i.shop_id, i.generation::text, s.shopify_shop_id::text,
          greatest(i.activated_at, i.deactivated_at-interval '29 days') AS since`.execute(db);
      const row = claimed.rows[0];
      return row
        ? {
            shopId: row.shop_id,
            generation: row.generation,
            shopGid: `gid://shopify/Shop/${row.shopify_shop_id}`,
            since: new Date(row.since).toISOString(),
          }
        : null;
    },
    async keep({ shopId, generation }: EndedInstallation, reason: UninstallReason): Promise<void> {
      await sql`UPDATE installation_generations SET uninstall_reason=${reason}
        WHERE shop_id=${shopId} AND generation=${generation} AND deactivated_at IS NOT NULL`.execute(db);
    },
  };
}
export type UninstallReasonRepository = ReturnType<typeof createUninstallReasonRepository>;
