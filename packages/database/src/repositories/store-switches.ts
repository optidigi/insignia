import type {
  FeatureAudience,
  INCLUDED_PRODUCTS,
  StoreException,
  StoreSwitches,
  SwitchableFeature,
} from '@insignia/contracts';
import { type Kysely, sql } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import { holdLiveShop } from './live-shop.js';

/** One read of a few small rows, so callers can ask for it on every request. */
export async function readStoreSwitches(db: DatabaseExecutor, shopId: string): Promise<StoreSwitches> {
  const { rows } = await sql<StoreSwitches>`SELECT
      EXISTS (SELECT 1 FROM test_stores WHERE shop_id=${shopId}) AS "testStore",
      (SELECT coalesce(jsonb_object_agg(feature, audience), '{}') FROM feature_settings) AS audiences,
      (SELECT coalesce(jsonb_object_agg(name,
          jsonb_build_object('allowed', allowed, 'places', places, 'endsAt', ends_at)), '{}')
        FROM store_exceptions WHERE shop_id=${shopId}) AS exceptions`.execute(db);
  const [switches] = rows;
  if (!switches) throw new Error('Store switches unavailable');
  return switches;
}

/** Who changes it, from the verified login, and why. */
export type Operator = { operator: string; reason: string };
/** `gone`: no such store, or its data is erased. Then nothing was written. */
export type OperatorChange = 'changed' | 'unchanged' | 'gone';
export type SwitchList = {
  audiences: StoreSwitches['audiences'];
  exceptions: ({ shopId: string; shopDomain: string; name: keyof StoreSwitches['exceptions'] } & StoreException)[];
  testStores: { shopId: string; shopDomain: string }[];
};

export async function recordChange(
  tx: DatabaseExecutor,
  { operator, reason }: { operator: string; reason: string | null },
  entry: { shopId?: string; action: string; subject?: string; from?: unknown; to?: unknown },
) {
  const json = (value: unknown) => sql`${(value ?? null) === null ? null : JSON.stringify(value)}::jsonb`;
  await sql`INSERT INTO operator_changes (operator, reason, shop_id, action, subject, old_value, new_value)
    VALUES (${operator}, ${reason?.trim() || null}, ${entry.shopId ?? null}, ${entry.action},
      ${entry.subject ?? null}, ${json(entry.from)}, ${json(entry.to)})`.execute(tx);
}
export async function changeLiveStore(
  db: Kysely<Database>,
  shopId: string,
  write: (tx: DatabaseExecutor) => Promise<'changed' | 'unchanged'>,
): Promise<OperatorChange> {
  return withTransaction(db, async (tx) => ((await holdLiveShop(tx, shopId)) ? write(tx) : 'gone'));
}

/** The dashboard's side of the switches. Each change writes its line of `operator_changes` in the same transaction. */
export function createSwitchboardRepository(db: Kysely<Database>) {
  return {
    read: (shopId: string) => readStoreSwitches(db, shopId),
    /** Everything that isn't by plan, for all stores. Exceptions that ended are in it too. */
    async list(): Promise<SwitchList> {
      const { rows } = await sql<SwitchList>`SELECT
          (SELECT coalesce(jsonb_object_agg(feature, audience), '{}') FROM feature_settings) AS audiences,
          (SELECT coalesce(jsonb_agg(jsonb_build_object('shopId', shop_id, 'shopDomain', shop_domain, 'name', name,
              'allowed', allowed, 'places', places, 'endsAt', ends_at) ORDER BY name, shop_domain), '[]')
            FROM store_exceptions JOIN shops USING (shop_id)) AS exceptions,
          (SELECT coalesce(jsonb_agg(jsonb_build_object('shopId', shop_id, 'shopDomain', shop_domain)
              ORDER BY shop_domain), '[]') FROM test_stores JOIN shops USING (shop_id)) AS "testStores"`.execute(db);
      return rows[0] ?? { audiences: {}, exceptions: [], testStores: [] };
    },
    async setAudience(
      by: Operator,
      feature: SwitchableFeature,
      audience: FeatureAudience,
    ): Promise<'changed' | 'unchanged'> {
      return withTransaction(db, async (tx) => {
        const from = (
          await sql<{ audience: FeatureAudience | null }>`INSERT INTO feature_settings AS f (feature, audience)
            VALUES (${feature}, ${audience}) ON CONFLICT (feature) DO UPDATE SET audience=EXCLUDED.audience
            RETURNING old.audience`.execute(tx)
        ).rows[0]?.audience;
        if ((from ?? 'plan') === audience) return 'unchanged';
        await recordChange(tx, by, { action: 'feature_setting', subject: feature, from: from ?? 'plan', to: audience });
        return 'changed';
      });
    },
    /** null ends it now, so that the feature's setting and the plan decide again. */
    async setException(
      by: Operator,
      shopId: string,
      change:
        | { name: SwitchableFeature; exception: Omit<StoreException, 'places'> | null }
        | { name: typeof INCLUDED_PRODUCTS; exception: Omit<StoreException, 'allowed'> | null },
    ): Promise<OperatorChange> {
      const { name, exception } = change;
      return changeLiveStore(db, shopId, async (tx) => {
        const value = (row: 'old' | 'new') =>
          sql.raw(`CASE WHEN ${row}.shop_id IS NOT NULL THEN
            jsonb_build_object('allowed', ${row}.allowed, 'places', ${row}.places, 'endsAt', ${row}.ends_at) END`);
        const written = exception
          ? sql<{ from: unknown; to: unknown; same: boolean }>`
              INSERT INTO store_exceptions AS e (shop_id, name, allowed, places, ends_at)
              VALUES (${shopId}, ${name}, ${'allowed' in exception ? exception.allowed : true},
                ${'places' in exception ? exception.places : null}, ${exception.endsAt}::timestamptz)
              ON CONFLICT (shop_id, name) DO UPDATE
                SET allowed=EXCLUDED.allowed, places=EXCLUDED.places, ends_at=EXCLUDED.ends_at
              RETURNING ${value('old')} AS from, ${value('new')} AS to, old IS NOT DISTINCT FROM new AS same`
          : sql<{ from: unknown; to: unknown; same: boolean }>`
              DELETE FROM store_exceptions WHERE shop_id=${shopId} AND name=${name}
              RETURNING ${value('old')} AS from, NULL AS to, false AS same`;
        const row = (await written.execute(tx)).rows[0];
        if (!row || row.same) return 'unchanged';
        await recordChange(tx, by, { shopId, action: 'store_exception', subject: name, from: row.from, to: row.to });
        return 'changed';
      });
    },
    async setTestStore(by: Operator, shopId: string, testStore: boolean): Promise<OperatorChange> {
      return changeLiveStore(db, shopId, async (tx) => {
        const { rows } = await (testStore
          ? sql`INSERT INTO test_stores (shop_id) VALUES (${shopId}) ON CONFLICT DO NOTHING RETURNING 1`
          : sql`DELETE FROM test_stores WHERE shop_id=${shopId} RETURNING 1`
        ).execute(tx);
        if (!rows.length) return 'unchanged';
        await recordChange(tx, by, { shopId, action: 'test_store', from: !testStore, to: testStore });
        return 'changed';
      });
    },
  };
}
