import { randomBytes } from 'node:crypto';
import type { UsagePlan } from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../client/database.js';

export type StoreAnalytics = { analyticsId: string; secret: Buffer; plan: UsagePlan | null; shopDomain: string };

export function createStoreAnalyticsRepository(db: Kysely<Database>) {
  /** `off` when the store turned usage statistics off, null without a row. */
  async function read(shopId: string): Promise<StoreAnalytics | 'off' | null> {
    const row = (
      await sql<{
        on: boolean;
        analytics_id: string | null;
        secret: Buffer;
        plan: UsagePlan | null;
        shop_domain: string;
      }>`
        SELECT coalesce(p.usage_statistics, true) AS on, a.analytics_id::text, a.secret, a.plan, s.shop_domain
        FROM shops s LEFT JOIN merchant_preferences p USING (shop_id) LEFT JOIN store_analytics a USING (shop_id)
        WHERE s.shop_id=${shopId}`.execute(db)
    ).rows[0];
    if (row && !row.on) return 'off';
    return row?.analytics_id
      ? { analyticsId: row.analytics_id, secret: row.secret, plan: row.plan, shopDomain: row.shop_domain }
      : null;
  }
  return {
    /** Null while the store has usage statistics off, and once its data is erased until it installs again. */
    async identity(shopId: string): Promise<StoreAnalytics | null> {
      const known = await read(shopId);
      if (known) return known === 'off' ? null : known;
      await db.transaction().execute(async (tx) => {
        // The worker has only two connections; losing an event is better than holding one.
        await sql`SET LOCAL lock_timeout='200ms'`.execute(tx);
        // The erasure locks the shop too. Only the next statement sees one that finished while this one waited.
        await sql`SELECT 1 FROM shops WHERE shop_id=${shopId} FOR KEY SHARE`.execute(tx);
        await sql`INSERT INTO store_analytics (shop_id, secret)
          SELECT s.shop_id, ${randomBytes(32)} FROM shops s WHERE s.shop_id=${shopId} AND NOT EXISTS (
            SELECT 1 FROM shop_privacy_fences f
            WHERE f.shop_id=s.shop_id AND f.installation_generation=s.current_generation)
            AND NOT EXISTS (SELECT 1 FROM merchant_preferences p WHERE p.shop_id=s.shop_id AND NOT p.usage_statistics)
          ON CONFLICT (shop_id) DO NOTHING`.execute(tx);
      });
      const made = await read(shopId);
      return made === 'off' ? null : made;
    },
    /** The plan it replaces, once per change; null for the first plan seen, or when nothing changed. */
    async changePlan(shopId: string, plan: UsagePlan): Promise<UsagePlan | null> {
      const changed = await sql<{ plan: UsagePlan | null }>`
        WITH before AS (SELECT shop_id, plan FROM store_analytics
          WHERE shop_id=${shopId} AND plan IS DISTINCT FROM ${plan} FOR UPDATE)
        UPDATE store_analytics a SET plan=${plan} FROM before WHERE a.shop_id=before.shop_id RETURNING before.plan`.execute(
        db,
      );
      return changed.rows[0]?.plan ?? null;
    },
    /** Claims it until its next attempt, which waits longer each time. */
    async claimDeletion(): Promise<string | null> {
      const claimed = await sql<{ analytics_id: string }>`
        UPDATE analytics_deletions SET attempts=attempts+1,
          next_attempt_at=clock_timestamp()+least(interval '5 minutes'*power(2,least(attempts,9)),interval '1 day')
        WHERE analytics_id=(SELECT analytics_id FROM analytics_deletions WHERE next_attempt_at<=clock_timestamp()
          ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING analytics_id::text`.execute(db);
      return claimed.rows[0]?.analytics_id ?? null;
    },
    /** `deleting`: looked at again a day later. `gone`: PostHog has no person left and no deletion of events pending, which ends the job. */
    async settleDeletion(analyticsId: string, state: 'deleting' | 'gone'): Promise<void> {
      if (state === 'gone')
        await sql`DELETE FROM analytics_deletions WHERE analytics_id=${analyticsId}::uuid`.execute(db);
      else
        await sql`UPDATE analytics_deletions SET attempts=0, next_attempt_at=clock_timestamp()+interval '1 day'
          WHERE analytics_id=${analyticsId}::uuid`.execute(db);
    },
  };
}
export type StoreAnalyticsRepository = ReturnType<typeof createStoreAnalyticsRepository>;
