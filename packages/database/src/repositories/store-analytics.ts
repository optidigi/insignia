import { randomBytes } from 'node:crypto';
import { grantedAccess, PLAN_FEATURES } from '@insignia/application';
import type { DesignerReport, StoreSwitches, UsagePlan } from '@insignia/contracts';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import type { Database, DatabaseExecutor } from '../client/database.js';
import { holdLiveShop } from './live-shop.js';
import { storeSwitchColumns } from './store-switches.js';
import { isTestStore } from './test-store.js';

export type StoreAnalytics = {
  analyticsId: string;
  secret: Buffer;
  plan: UsagePlan | null;
  testStore: boolean;
  /** What the store may use now. Null without a known plan. */
  features: string[] | null;
};

/** The runbook's block for an objection takes the same lock. */
export const lockDesignerDays = (tx: DatabaseExecutor, shopId: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${`designer-days:${shopId}`}, 0))`.execute(tx);

export function createStoreAnalyticsRepository(db: Kysely<Database>) {
  /** `off` when the store turned usage statistics off, null without a row. */
  async function read(shopId: string): Promise<StoreAnalytics | 'off' | null> {
    const facts = (switches: RawBuilder<unknown>) =>
      sql<
        {
          on: boolean;
          analytics_id: string | null;
          secret: Buffer;
          plan: UsagePlan | null;
          test_store: boolean;
        } & (StoreSwitches | { audiences: null })
      >`
        SELECT coalesce(p.usage_statistics, true) AS on, a.analytics_id::text, a.secret, n.plan,
          ${isTestStore} AS test_store, ${switches}
        FROM shops s LEFT JOIN merchant_preferences p USING (shop_id) LEFT JOIN store_analytics a USING (shop_id)
          LEFT JOIN store_plans n USING (shop_id)
        WHERE s.shop_id=${shopId}`.execute(db);
    const { rows } = await facts(storeSwitchColumns(shopId)).catch((error) => {
      // Before migration 119 the worker may not read who has which feature. Its events then go without them.
      if (error?.code !== '42501') throw error;
      return facts(sql`NULL AS audiences`);
    });
    const row = rows[0];
    if (row && !row.on) return 'off';
    if (!row?.analytics_id) return null;
    const { plan } = row;
    return {
      analyticsId: row.analytics_id,
      secret: row.secret,
      plan,
      testStore: row.test_store,
      features:
        plan && plan !== 'none' && row.audiences
          ? grantedAccess({ features: PLAN_FEATURES[plan] }, row, new Date()).features
          : null,
    };
  }
  /** Null while the store has usage statistics off, and once its data is erased until it installs again. */
  async function identity(shopId: string): Promise<StoreAnalytics | null> {
    const known = await read(shopId);
    if (known) return known === 'off' ? null : known;
    await db.transaction().execute(async (tx) => {
      // The worker has only two connections; losing an event is better than holding one.
      await sql`SET LOCAL lock_timeout='200ms'`.execute(tx);
      if (!(await holdLiveShop(tx, shopId))) return;
      await sql`INSERT INTO store_analytics (shop_id, secret)
        SELECT ${shopId}, ${randomBytes(32)}
        WHERE NOT EXISTS (SELECT 1 FROM merchant_preferences p WHERE p.shop_id=${shopId} AND NOT p.usage_statistics)
        ON CONFLICT (shop_id) DO NOTHING`.execute(tx);
    });
    const made = await read(shopId);
    return made === 'off' ? null : made;
  }
  async function shopIdOf(shopDomain: string): Promise<string | null> {
    const shop = await sql<{ shop_id: string }>`SELECT shop_id FROM shops WHERE shop_domain=${shopDomain}`.execute(db);
    return shop.rows[0]?.shop_id ?? null;
  }
  return {
    identity,
    shopId: shopIdOf,
    async inboxShopId(inboxId: string): Promise<string | null> {
      const inbox = await sql<{ shop_id: string | null }>`
        SELECT shop_id FROM inbox_messages WHERE id=${inboxId}`.execute(db);
      return inbox.rows[0]?.shop_id ?? null;
    },
    /** Adds one to the store's day of now, in UTC. */
    async countDesigner(shopDomain: string, code: DesignerReport): Promise<void> {
      const shopId = await shopIdOf(shopDomain);
      if (!shopId || !(await identity(shopId))) return;
      await db.transaction().execute(async (tx) => {
        // Turning statistics off takes this lock before it removes the counts, so no count can follow the removal.
        await lockDesignerDays(tx, shopId);
        await sql`INSERT INTO designer_days AS d (shop_id, day, counts)
          SELECT a.shop_id, (clock_timestamp() AT TIME ZONE 'UTC')::date, jsonb_build_object(${code}::text, 1)
          FROM store_analytics a WHERE a.shop_id=${shopId}
            AND NOT EXISTS (SELECT 1 FROM merchant_preferences p WHERE p.shop_id=a.shop_id AND NOT p.usage_statistics)
          ON CONFLICT (shop_id, day) DO UPDATE
            SET counts=d.counts || jsonb_build_object(${code}::text, coalesce((d.counts->>${code}::text)::int, 0)+1)`.execute(
          tx,
        );
      });
    },
    /**
     * Takes one finished day out, so it is sent at most once. It waits ten minutes after midnight for a count that was
     * being written then.
     */
    async takeDesignerDay(): Promise<{ shopId: string; day: string; counts: Record<string, number> } | null> {
      const taken = await sql<{ shop_id: string; day: string; counts: Record<string, number> }>`
        DELETE FROM designer_days WHERE (shop_id, day)=(SELECT shop_id, day FROM designer_days
          WHERE day<((clock_timestamp()-interval '10 minutes') AT TIME ZONE 'UTC')::date ORDER BY day, shop_id LIMIT 1)
        RETURNING shop_id, day::text, counts`.execute(db);
      const row = taken.rows[0];
      return row ? { shopId: row.shop_id, day: row.day, counts: row.counts } : null;
    },
    /** Claims it until its next attempt, which waits longer each time. */
    async claimDeletion(): Promise<{ analyticsId: string; personUuid: string | null } | null> {
      const claimed = await sql<{ analytics_id: string; person_uuid: string | null }>`
        UPDATE analytics_deletions SET attempts=attempts+1,
          next_attempt_at=clock_timestamp()+least(interval '5 minutes'*power(2,least(attempts,9)),interval '1 day')
        WHERE analytics_id=(SELECT analytics_id FROM analytics_deletions WHERE next_attempt_at<=clock_timestamp()
          ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING analytics_id::text, person_uuid::text`.execute(db);
      const row = claimed.rows[0];
      return row ? { analyticsId: row.analytics_id, personUuid: row.person_uuid } : null;
    },
    /** Before the request, so that a worker that stops right after it still knows whom to ask about. */
    async rememberDeletedPerson(analyticsId: string, personUuid: string): Promise<void> {
      await sql`UPDATE analytics_deletions SET person_uuid=${personUuid}::uuid
        WHERE analytics_id=${analyticsId}::uuid`.execute(db);
    },
    /** `deleting`: looked at again a day later. `gone`: ends the job. */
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
