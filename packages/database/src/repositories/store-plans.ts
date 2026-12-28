import type { UsagePlan } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { type Database, withTransaction } from '../client/database.js';
import { holdLiveShop } from './live-shop.js';

export function createStorePlanRepository(db: Kysely<Database>) {
  return {
    /**
     * Keeps the last plan of a store. Writes only a change, or once a day that it is still the same, and never an answer
     * older than the known one. Returns the plan it replaces, once per change; null for the first plan or no change.
     */
    async see(shopId: string, plan: UsagePlan, seenAt: string): Promise<UsagePlan | null> {
      const known = await sql`SELECT 1 FROM store_plans WHERE shop_id=${shopId} AND seen_at >=
        ${seenAt}::timestamptz - CASE WHEN plan=${plan} THEN interval '1 day' ELSE interval '0' END`.execute(db);
      if (known.rows.length) return null;
      return withTransaction(db, async (tx) => {
        if (!(await holdLiveShop(tx, shopId))) return null;
        const written = await sql<{ from: UsagePlan | null }>`
          INSERT INTO store_plans AS p (shop_id, plan, seen_at) VALUES (${shopId}, ${plan}, ${seenAt})
          ON CONFLICT (shop_id) DO UPDATE SET plan=EXCLUDED.plan, seen_at=EXCLUDED.seen_at
            WHERE p.seen_at < EXCLUDED.seen_at
          RETURNING nullif(old.plan, new.plan) AS from`.execute(tx);
        return written.rows[0]?.from ?? null;
      });
    },
  };
}
export type StorePlanRepository = ReturnType<typeof createStorePlanRepository>;
