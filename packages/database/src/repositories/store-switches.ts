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
import { isDevelopmentStore } from './test-store.js';

/** A share is a number, any other audience its name. */
const audience = sql`coalesce(to_jsonb(share), to_jsonb(audience))`;
const audiences = sql`(SELECT coalesce(jsonb_object_agg(feature, ${audience}), '{}') FROM feature_settings) AS audiences`;
/** The columns of `StoreSwitches`. */
export const storeSwitchColumns = (shopId: string) => sql`
      ${shopId}::text AS "shopId",
      coalesce((SELECT ${isDevelopmentStore} FROM shops s WHERE s.shop_id=${shopId}), false) AS "developmentStore",
      EXISTS (SELECT 1 FROM test_stores WHERE shop_id=${shopId}) AS "testStore",
      ${audiences},
      (SELECT coalesce(jsonb_object_agg(name,
          jsonb_build_object('allowed', allowed, 'places', places, 'endsAt', ends_at)), '{}')
        FROM store_exceptions WHERE shop_id=${shopId}) AS exceptions`;
/** One read of a few small rows, so callers can ask for it on every request. */
export async function readStoreSwitches(db: DatabaseExecutor, shopId: string): Promise<StoreSwitches> {
  const { rows } = await sql<StoreSwitches>`SELECT ${storeSwitchColumns(shopId)}`.execute(db);
  const [switches] = rows;
  if (!switches) throw new Error('Store switches unavailable');
  return switches;
}

/** Who changes it, from the verified login, and why. */
export type Operator = { operator: string; reason: string };
/** `id`: its line in `operator_changes`. Otherwise nothing was written. `gone`: no such store, or its data is erased. `changed-meanwhile`: it is no
 * longer what the operator saw (`from`), because another change was first. */
export type OperatorChange = { id: string } | 'unchanged' | 'gone' | 'changed-meanwhile';
export type SwitchList = {
  audiences: StoreSwitches['audiences'];
  exceptions: ({ shopId: string; shopDomain: string; name: keyof StoreSwitches['exceptions'] } & StoreException)[];
};

export async function recordChange(
  tx: DatabaseExecutor,
  { operator, reason }: { operator: string; reason: string | null },
  entry: { shopId?: string; action: string; subject?: string; from?: unknown; to?: unknown },
): Promise<{ id: string }> {
  const json = (value: unknown) => sql`${(value ?? null) === null ? null : JSON.stringify(value)}::jsonb`;
  const { rows } = await sql<{
    id: string;
  }>`INSERT INTO operator_changes (operator, reason, shop_id, action, subject, old_value, new_value)
    VALUES (${operator}, ${reason?.trim() || null}, ${entry.shopId ?? null}, ${entry.action},
      ${entry.subject ?? null}, ${json(entry.from)}, ${json(entry.to)}) RETURNING change_id::text AS id`.execute(tx);
  if (!rows[0]) throw new Error('Change not recorded');
  return rows[0];
}
/** Changes of one store wait for each other, so `write` reads what the one before it left. The app's own work doesn't
 * wait for them. */
export async function changeLiveStore(
  db: Kysely<Database>,
  shopId: string,
  write: (tx: DatabaseExecutor) => Promise<OperatorChange>,
): Promise<OperatorChange> {
  return withTransaction(db, async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`store-change:${shopId}`}, 0))`.execute(tx);
    return (await holdLiveShop(tx, shopId)) ? write(tx) : 'gone';
  });
}
const exceptionKey = (one: StoreException | null | undefined) =>
  JSON.stringify(one ? [one.allowed, one.places, one.endsAt && Date.parse(one.endsAt)] : null);

/** The dashboard's side of the switches. Each change writes its line of `operator_changes` in the same transaction. */
export function createSwitchboardRepository(db: Kysely<Database>) {
  return {
    read: (shopId: string) => readStoreSwitches(db, shopId),
    /** Everything that isn't by plan, for all stores. Exceptions that ended are in it too. */
    async list(): Promise<SwitchList> {
      const { rows } = await sql<SwitchList>`SELECT
          ${audiences},
          (SELECT coalesce(jsonb_agg(jsonb_build_object('shopId', shop_id, 'shopDomain', shop_domain, 'name', name,
              'allowed', allowed, 'places', places, 'endsAt', ends_at) ORDER BY name, shop_domain), '[]')
            FROM store_exceptions JOIN shops USING (shop_id)) AS exceptions`.execute(db);
      return rows[0] ?? { audiences: {}, exceptions: [] };
    },
    async setAudience(
      by: Operator,
      feature: SwitchableFeature,
      { from, to }: { from: FeatureAudience; to: FeatureAudience },
    ): Promise<OperatorChange> {
      return withTransaction(db, async (tx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`feature-setting:${feature}`}, 0))`.execute(tx);
        const { rows } = await sql<{ audience: FeatureAudience }>`
          SELECT ${audience} AS audience FROM feature_settings WHERE feature=${feature}`.execute(tx);
        if ((rows[0]?.audience ?? 'plan') !== from) return 'changed-meanwhile';
        if (from === to) return 'unchanged';
        const [name, share] = typeof to === 'number' ? ['share', to] : [to, null];
        await sql`INSERT INTO feature_settings (feature, audience, share) VALUES (${feature}, ${name}, ${share})
          ON CONFLICT (feature) DO UPDATE SET audience=EXCLUDED.audience, share=EXCLUDED.share`.execute(tx);
        return recordChange(tx, by, { action: 'feature_setting', subject: feature, from, to });
      });
    },
    /** null ends it now, so that the feature's setting and the plan decide again. */
    async setException(
      by: Operator,
      shopId: string,
      change: { from: StoreException | null } & (
        | { name: SwitchableFeature; to: Omit<StoreException, 'places'> | null }
        | { name: typeof INCLUDED_PRODUCTS; to: Omit<StoreException, 'allowed'> | null }
      ),
    ): Promise<OperatorChange> {
      const { name, from, to: exception } = change;
      return changeLiveStore(db, shopId, async (tx) => {
        const { exceptions } = await readStoreSwitches(tx, shopId);
        if (exceptionKey(exceptions[name]) !== exceptionKey(from)) return 'changed-meanwhile';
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
        return recordChange(tx, by, { shopId, action: 'store_exception', subject: name, from: row.from, to: row.to });
      });
    },
    async setTestStore(
      by: Operator,
      shopId: string,
      { from, to }: { from: boolean; to: boolean },
    ): Promise<OperatorChange> {
      return changeLiveStore(db, shopId, async (tx) => {
        if ((await readStoreSwitches(tx, shopId)).testStore !== from) return 'changed-meanwhile';
        if (from === to) return 'unchanged';
        await (to
          ? sql`INSERT INTO test_stores (shop_id) VALUES (${shopId})`
          : sql`DELETE FROM test_stores WHERE shop_id=${shopId}`
        ).execute(tx);
        return recordChange(tx, by, { shopId, action: 'test_store', from, to });
      });
    },
  };
}
