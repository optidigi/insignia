import type { UsagePlan } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { type Database, withTransaction } from '../client/database.js';
import { holdLiveShop } from './live-shop.js';

/** `paid`: the plan costs money, also during a trial. `stopsAt`: when it ends, if the store doesn't go on paying. */
export type SeenPlan = { plan: UsagePlan; paid: boolean; stopsAt: string | null };

/** The last known plan `p` of a store in its installation `i`. An uninstall before that ended it, as in `plan_changes`. */
export const joinStorePlan = sql`LEFT JOIN store_plans p ON p.shop_id=i.shop_id AND NOT EXISTS (
  SELECT 1 FROM installation_generations e
  WHERE e.shop_id=i.shop_id AND e.generation<i.generation AND e.deactivated_at>=p.seen_at)`;

export function createStorePlanRepository(db: Kysely<Database>) {
  return {
    /**
     * Keeps the last plan of a store. Writes only a change, or once a day that it is still the same, and never an answer
     * older than the known one. The first answer of an installation is always written, because the uninstall before it
     * ended the plan in `plan_changes`, to which the database adds each change. Returns the plan it replaces, once per
     * change; null for the first plan or no change.
     */
    async see(shopId: string, { plan, paid, stopsAt }: SeenPlan, seenAt: string): Promise<UsagePlan | null> {
      const known = await sql`SELECT 1 FROM store_plans WHERE shop_id=${shopId} AND seen_at >=
        ${seenAt}::timestamptz - CASE WHEN plan=${plan} AND paid=${paid} AND stops_at IS NOT DISTINCT FROM ${stopsAt}
          THEN interval '1 day' ELSE interval '0' END
        AND seen_at >= (SELECT i.activated_at FROM shops s JOIN installation_generations i
          ON i.shop_id=s.shop_id AND i.generation=s.current_generation WHERE s.shop_id=${shopId})`.execute(db);
      if (known.rows.length) return null;
      return withTransaction(db, async (tx) => {
        if (!(await holdLiveShop(tx, shopId))) return null;
        const written = await sql<{ from: UsagePlan | null }>`
          INSERT INTO store_plans AS p (shop_id, plan, paid, stops_at, seen_at)
            VALUES (${shopId}, ${plan}, ${paid}, ${stopsAt}, ${seenAt})
          ON CONFLICT (shop_id) DO UPDATE SET plan=EXCLUDED.plan, paid=EXCLUDED.paid, stops_at=EXCLUDED.stops_at,
              seen_at=EXCLUDED.seen_at
            WHERE p.seen_at < EXCLUDED.seen_at
          RETURNING nullif(old.plan, new.plan) AS from`.execute(tx);
        return written.rows[0]?.from ?? null;
      });
    },
    /**
     * Claims the installed store whose plan wasn't seen for longest, if that is over a day ago. No other process gets it
     * then, and after a failure it comes back a day later.
     */
    async claimLook(): Promise<{ shopId: string; shopGid: string } | null> {
      const claimed = await sql<{ shop_id: string; shopify_shop_id: string }>`
        UPDATE installation_generations i SET plan_checked_at=clock_timestamp() FROM shops s
        WHERE s.shop_id=i.shop_id AND (i.shop_id, i.generation)=(
          SELECT c.shop_id, c.generation FROM installation_generations c
          JOIN shops t ON t.shop_id=c.shop_id AND t.current_generation=c.generation
          LEFT JOIN store_plans p ON p.shop_id=c.shop_id
          WHERE c.deactivated_at IS NULL AND t.shopify_shop_id IS NOT NULL
            AND (c.plan_checked_at IS NULL OR c.plan_checked_at<clock_timestamp()-interval '1 day')
            AND (p.paid IS NULL OR p.seen_at<clock_timestamp()-interval '1 day')
            AND NOT EXISTS (SELECT 1 FROM shop_privacy_fences f
              WHERE f.shop_id=c.shop_id AND f.installation_generation=c.generation)
          ORDER BY p.seen_at NULLS FIRST, c.shop_id LIMIT 1 FOR NO KEY UPDATE OF c SKIP LOCKED)
        RETURNING i.shop_id, s.shopify_shop_id`.execute(db);
      const row = claimed.rows[0];
      return row ? { shopId: row.shop_id, shopGid: `gid://shopify/Shop/${row.shopify_shop_id}` } : null;
    },
  };
}
export type StorePlanRepository = ReturnType<typeof createStorePlanRepository>;
