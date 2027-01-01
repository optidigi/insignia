import {
  isChanged,
  type KnownStore,
  type StoresAction,
  type SwitchEvent,
  sameException,
  sameStore,
  storeOutcome,
} from '@insignia/application';
import {
  type FeatureAudience,
  type INCLUDED_PRODUCTS,
  MAX_GROUP_NAME,
  MAX_STORES_AT_ONCE,
  type StoreException,
  type StoreSwitches,
  SWITCHABLE_FEATURES,
  type SwitchableFeature,
} from '@insignia/contracts';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import { type Database, type DatabaseExecutor, withTransaction } from '../client/database.js';
import { holdLiveShops } from './live-shop.js';
import { joinStorePlan } from './store-plans.js';
import { isDevelopmentStore } from './test-store.js';

/** A share is a number, any other audience its name. */
const audience = sql`coalesce(to_jsonb(share), to_jsonb(audience))`;
const settings = sql`
      (SELECT coalesce(jsonb_object_agg(feature, ${audience}), '{}') FROM feature_settings) AS audiences,
      (SELECT coalesce(jsonb_agg(feature ORDER BY feature), '[]') FROM feature_settings WHERE paused) AS paused`;
/** The columns of `StoreSwitches`. */
export const storeSwitchColumns = (shopId: string | RawBuilder<unknown>) => sql`
      ${shopId}::text AS "shopId",
      coalesce((SELECT ${isDevelopmentStore} FROM shops s WHERE s.shop_id=${shopId}), false) AS "developmentStore",
      EXISTS (SELECT 1 FROM test_stores WHERE shop_id=${shopId}) AS "testStore",
      ${settings},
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
/** `ids`: the lines of the stores that were changed. */
export type StoresChange = { ids: string[] } | 'unchanged' | 'gone' | 'changed-meanwhile';
export type SwitchList = Pick<StoreSwitches, 'audiences' | 'paused'> & {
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
/** Each once, always in the same order, so that two changes never wait for each other. */
const inOrder = (shopIds: readonly string[]) => [...new Set(shopIds)].sort();
/** Changes of a store wait for each other, so `write` reads what the one before it left. The app's own work doesn't wait
 * for them. */
export async function changeLiveStores<Change>(
  db: Kysely<Database>,
  shopIds: readonly string[],
  write: (tx: DatabaseExecutor) => Promise<Change>,
): Promise<Change | 'gone'> {
  const ids = inOrder(shopIds);
  return withTransaction(db, async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('store-change:' || id, 0))
      FROM unnest(${ids}::text[]) AS id`.execute(tx);
    return (await holdLiveShops(tx, ids)) ? write(tx) : 'gone';
  });
}
export const changeLiveStore = (
  db: Kysely<Database>,
  shopId: string,
  write: (tx: DatabaseExecutor) => Promise<OperatorChange>,
): Promise<OperatorChange> => changeLiveStores(db, [shopId], write);

/** Null ends the exception. Returns the new lines of the log: none for a store that had exactly this. */
async function writeExceptions(
  tx: DatabaseExecutor,
  { operator, reason }: { operator: string; reason: string | null },
  shopIds: readonly string[],
  name: string,
  exception: StoreException | null,
  groupId: string | null = null,
): Promise<string[]> {
  const value = (row: 'old' | 'new') =>
    sql.raw(`CASE WHEN ${row}.shop_id IS NOT NULL THEN
      jsonb_build_object('allowed', ${row}.allowed, 'places', ${row}.places, 'endsAt', ${row}.ends_at) END`);
  const written = exception
    ? sql`INSERT INTO store_exceptions (shop_id, name, allowed, places, ends_at)
        SELECT id, ${name}, ${exception.allowed}::boolean, ${exception.places}::integer, ${exception.endsAt}::timestamptz
        FROM unnest(${shopIds}::text[]) AS id
        ON CONFLICT (shop_id, name) DO UPDATE
          SET allowed=EXCLUDED.allowed, places=EXCLUDED.places, ends_at=EXCLUDED.ends_at
        RETURNING shop_id, ${value('old')} AS old_value, ${value('new')} AS new_value`
    : sql`DELETE FROM store_exceptions WHERE shop_id=ANY(${shopIds}::text[]) AND name=${name}
        RETURNING shop_id, ${value('old')} AS old_value, NULL::jsonb AS new_value`;
  const { rows } = await sql<{ id: string }>`WITH written AS (${written})
    INSERT INTO operator_changes (operator, reason, shop_id, action, subject, old_value, new_value, group_id)
    SELECT ${operator}, ${reason?.trim() || null}, shop_id, 'store_exception', ${name}, old_value, new_value, ${groupId}::uuid
    FROM written WHERE old_value IS DISTINCT FROM new_value RETURNING change_id::text AS id`.execute(tx);
  return rows.map(({ id }) => id);
}
const firstLine = ([id]: string[]): OperatorChange => (id === undefined ? 'unchanged' : { id });

type FeatureSetting = { audience: FeatureAudience; paused: boolean };
/** Holds the setting until the transaction ends. `shared`: only against a change of the setting itself. */
async function holdSetting(
  tx: DatabaseExecutor,
  feature: SwitchableFeature,
  { shared = false } = {},
): Promise<FeatureSetting> {
  const lock = sql.raw(shared ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock');
  await sql`SELECT ${lock}(hashtextextended(${`feature-setting:${feature}`}, 0))`.execute(tx);
  const { rows } = await sql<FeatureSetting>`
    SELECT ${audience} AS audience, paused FROM feature_settings WHERE feature=${feature}`.execute(tx);
  return rows[0] ?? { audience: 'plan', paused: false };
}

/** What a change for many stores looks at, of each of them. */
async function readKnownStores(tx: DatabaseExecutor, shopIds: readonly string[]): Promise<KnownStore[]> {
  const { rows } = await sql<KnownStore>`
    SELECT ${storeSwitchColumns(sql.ref('c.shop_id'))}, p.plan, i.deactivated_at IS NOT NULL AS uninstalled
    FROM shops c JOIN installation_generations i ON i.shop_id=c.shop_id AND i.generation=c.current_generation
      ${joinStorePlan}
    WHERE c.shop_id=ANY(${shopIds}::text[])`.execute(tx);
  return rows;
}
const addMembers = (tx: DatabaseExecutor, groupId: string, shopIds: readonly string[]) =>
  sql`INSERT INTO store_group_members (group_id, shop_id)
    SELECT ${groupId}::uuid, id FROM unnest(${shopIds}::text[]) AS id ON CONFLICT DO NOTHING`.execute(tx);
/** Checked here, because PostgreSQL writes a name that it refuses to its log. */
function cleanName(name: string): string {
  const clean = name.replace(/[\s\p{C}]+/gu, ' ').trim();
  if (!clean || [...clean].length > MAX_GROUP_NAME)
    throw new Error(`A group's name has 1 to ${MAX_GROUP_NAME} characters`);
  return clean;
}
/** One name is given at a time, so a name that was free stays free. */
const holdGroupNames = (tx: DatabaseExecutor) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended('store-group-names', 0))`.execute(tx);

/** The dashboard's side of the switches. Each change writes its line of `operator_changes` in the same transaction. */
export function createSwitchboardRepository(db: Kysely<Database>) {
  return {
    read: (shopId: string) => readStoreSwitches(db, shopId),
    /** Everything that isn't by plan, for all stores. Exceptions that ended are in it too. */
    async list(): Promise<SwitchList> {
      const { rows } = await sql<SwitchList>`SELECT
          ${settings},
          (SELECT coalesce(jsonb_agg(jsonb_build_object('shopId', shop_id, 'shopDomain', shop_domain, 'name', name,
              'allowed', allowed, 'places', places, 'endsAt', ends_at) ORDER BY name, shop_domain), '[]')
            FROM store_exceptions JOIN shops USING (shop_id)) AS exceptions`.execute(db);
      return rows[0] ?? { audiences: {}, paused: [], exceptions: [] };
    },
    /** What the log says about who has a feature, oldest first. */
    async history(): Promise<SwitchEvent[]> {
      const { rows } = await sql<{ event: SwitchEvent }>`
        SELECT jsonb_build_object('at', to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'to', new_value) || CASE action
            WHEN 'feature_setting' THEN jsonb_build_object('kind', 'audience', 'feature', subject)
            WHEN 'feature_pause' THEN jsonb_build_object('kind', 'paused', 'feature', subject)
            WHEN 'store_exception' THEN
              jsonb_build_object('kind', 'exception', 'feature', subject, 'storeId', shop_id, 'group', g.name)
            ELSE jsonb_build_object('kind', 'test-store', 'storeId', shop_id) END AS event
        FROM operator_changes LEFT JOIN store_groups g USING (group_id)
        WHERE action='test_store' OR (action IN ('feature_setting', 'feature_pause', 'store_exception')
          AND subject=ANY(${SWITCHABLE_FEATURES}::text[]))
        ORDER BY change_id`.execute(db);
      return rows.map(({ event }) => event);
    },
    /** `paused`: whether the operator saw a paused feature. Then nobody gets or loses it by this. */
    async setAudience(
      by: Operator,
      feature: SwitchableFeature,
      { from, to, paused }: { from: FeatureAudience; to: FeatureAudience; paused: boolean },
    ): Promise<OperatorChange> {
      return withTransaction(db, async (tx) => {
        const now = await holdSetting(tx, feature);
        if (now.audience !== from || now.paused !== paused) return 'changed-meanwhile';
        if (from === to) return 'unchanged';
        const [name, share] = typeof to === 'number' ? ['share', to] : [to, null];
        await sql`INSERT INTO feature_settings (feature, audience, share) VALUES (${feature}, ${name}, ${share})
          ON CONFLICT (feature) DO UPDATE SET audience=EXCLUDED.audience, share=EXCLUDED.share`.execute(tx);
        return recordChange(tx, by, { action: 'feature_setting', subject: feature, from, to });
      });
    },
    /** Takes a feature from everyone who has it by us, or gives it back to them. `audience`: who the operator saw. */
    async setPaused(
      by: Operator,
      feature: SwitchableFeature,
      { from, to, audience }: { from: boolean; to: boolean; audience: FeatureAudience },
    ): Promise<OperatorChange> {
      return withTransaction(db, async (tx) => {
        const now = await holdSetting(tx, feature);
        if (now.audience !== audience || now.paused !== from) return 'changed-meanwhile';
        if (from === to) return 'unchanged';
        await sql`INSERT INTO feature_settings (feature, audience, paused) VALUES (${feature}, 'plan', ${to})
          ON CONFLICT (feature) DO UPDATE SET paused=EXCLUDED.paused`.execute(tx);
        return recordChange(tx, by, { action: 'feature_pause', subject: feature, from, to });
      });
    },
    /**
     * Gives a feature to many stores, changes its last day, or takes it back: for all of them or for none. `storeOutcome`
     * decides which of the seen stores are changed.
     *   * seen: every store that the operator chose, as the preview at `seenAt` had it.
     *   * groupId: when they were chosen as a group. Each one must still be in it.
     */
    async changeStores(
      by: { operator: string; reason: string | null },
      change: {
        action: StoresAction;
        feature: SwitchableFeature;
        endsAt: string | null;
        groupId: string | null;
        seen: readonly KnownStore[];
        seenAt: Date;
      },
    ): Promise<StoresChange> {
      const { action, feature, endsAt, groupId, seen, seenAt } = change;
      const ids = seen.map(({ shopId }) => shopId);
      if (ids.length > MAX_STORES_AT_ONCE || new Set(ids).size !== ids.length)
        throw new Error(`Choose at most ${MAX_STORES_AT_ONCE} stores, each once`);
      return changeLiveStores(db, ids, async (tx) => {
        await holdSetting(tx, feature, { shared: true });
        const now = new Map((await readKnownStores(tx, ids)).map((one) => [one.shopId, one]));
        const isSeen = (one: KnownStore) => {
          const found = now.get(one.shopId);
          return found !== undefined && sameStore(found, one, feature);
        };
        if (!seen.every(isSeen)) return 'changed-meanwhile';
        if (groupId !== null) {
          const { rows } = await sql`SELECT 1 FROM store_groups g WHERE group_id=${groupId}::uuid
            AND (SELECT count(*) FROM store_group_members m WHERE m.group_id=g.group_id
              AND m.shop_id=ANY(${ids}::text[]))=${ids.length} FOR KEY SHARE OF g`.execute(tx);
          if (!rows.length) return 'changed-meanwhile';
        }
        const changed = seen.filter((one) => isChanged(storeOutcome(action, one, feature, seenAt)));
        const lines = await writeExceptions(
          tx,
          by,
          changed.map(({ shopId }) => shopId),
          feature,
          action === 'take-back' ? null : { allowed: true, places: null, endsAt },
          groupId,
        );
        return lines.length ? { ids: lines } : 'unchanged';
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
        if (!sameException(exceptions[name], from)) return 'changed-meanwhile';
        return firstLine(
          await writeExceptions(tx, by, [shopId], name, exception && { allowed: true, places: null, ...exception }),
        );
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

    async groups(): Promise<{ id: string; name: string; storeIds: string[] }[]> {
      const { rows } = await sql<{ id: string; name: string; storeIds: string[] }>`
        SELECT group_id::text AS id, name, coalesce(jsonb_agg(shop_id ORDER BY shop_id) FILTER (WHERE shop_id IS NOT NULL), '[]')
          AS "storeIds"
        FROM store_groups LEFT JOIN store_group_members USING (group_id) GROUP BY group_id ORDER BY lower(name)`.execute(
        db,
      );
      return rows;
    },
    /** A group changes nothing for its stores, so it isn't in the log. Capitals don't make another name. */
    async makeGroup(name: string, shopIds: readonly string[]): Promise<{ id: string } | 'gone' | 'name-taken'> {
      return withTransaction(db, async (tx) => {
        const ids = inOrder(shopIds);
        await holdGroupNames(tx);
        if (!(await holdLiveShops(tx, ids))) return 'gone';
        const { rows } = await sql<{ id: string }>`INSERT INTO store_groups (name) VALUES (${cleanName(name)})
          ON CONFLICT (lower(name)) DO NOTHING RETURNING group_id::text AS id`.execute(tx);
        const [group] = rows;
        if (!group) return 'name-taken';
        await addMembers(tx, group.id, ids);
        return group;
      });
    },
    async renameGroup(groupId: string, name: string): Promise<'saved' | 'gone' | 'name-taken'> {
      const wanted = cleanName(name);
      return withTransaction(db, async (tx) => {
        await holdGroupNames(tx);
        const { rows } = await sql`SELECT 1 FROM store_groups
          WHERE lower(name)=lower(${wanted}) AND group_id<>${groupId}::uuid`.execute(tx);
        if (rows.length) return 'name-taken';
        const { numAffectedRows } = await sql`
          UPDATE store_groups SET name=${wanted} WHERE group_id=${groupId}::uuid`.execute(tx);
        return numAffectedRows ? 'saved' : 'gone';
      });
    },
    /** What its stores were given stays. */
    async deleteGroup(groupId: string): Promise<'saved' | 'gone'> {
      const { numAffectedRows } = await sql`DELETE FROM store_groups WHERE group_id=${groupId}::uuid`.execute(db);
      return numAffectedRows ? 'saved' : 'gone';
    },
    /** All of it or nothing: `gone` when the group or a store to put in is no longer there. */
    async changeGroup(
      groupId: string,
      { add, remove }: { add: readonly string[]; remove: readonly string[] },
    ): Promise<'saved' | 'gone'> {
      const added = inOrder(add);
      return withTransaction(db, async (tx) => {
        // Changes of one group wait for each other. Giving a feature by group doesn't wait for them.
        const { rows } = await sql`
          SELECT 1 FROM store_groups WHERE group_id=${groupId}::uuid FOR NO KEY UPDATE`.execute(tx);
        if (!rows.length || !(await holdLiveShops(tx, added))) return 'gone';
        await addMembers(tx, groupId, added);
        await sql`DELETE FROM store_group_members
          WHERE group_id=${groupId}::uuid AND shop_id=ANY(${remove}::text[])`.execute(tx);
        return 'saved';
      });
    },
  };
}
