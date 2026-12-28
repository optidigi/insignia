import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSwitchboard, type Switchboard } from '../src/index.js';
import { createStoreAnalyticsRepository } from '../src/repositories/store-analytics.js';
import {
  createErasableShop,
  type ErasableShop,
  eraseShop,
  reinstallShop,
  uninstallShop,
} from './support/erasable-shop.js';
import { openTestDatabase } from './support/postgres.js';

const by = { operator: 'owner@example.com', reason: 'Asked for it' };
const NONE = { testStore: false, audiences: {}, exceptions: {} };

describe.runIf(Boolean(process.env.DATABASE_URL))('store switches', { timeout: 30_000 }, () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  const role = `dashboard_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool;
  let board: Switchboard;
  beforeAll(async () => {
    db = await openTestDatabase();
    // The least that the dashboard's role needs, as `createSwitchboard` names it.
    await sql
      .raw(
        `CREATE ROLE ${role} NOLOGIN;
        GRANT SELECT, INSERT, UPDATE, DELETE ON feature_settings, store_exceptions, test_stores TO ${role};
        GRANT INSERT ON operator_changes TO ${role};
        GRANT SELECT(shop_id, shop_domain, current_generation), UPDATE(updated_at) ON shops TO ${role};
        GRANT SELECT(shop_id, installation_generation) ON shop_privacy_fences TO ${role}`,
      )
      .execute(db);
    pool = new Pool({ connectionString: process.env.DATABASE_URL, options: `-c role=${role}` });
    board = createSwitchboard(pool);
  });
  afterAll(async () => {
    await pool.end();
    await sql.raw(`DROP OWNED BY ${role}; DROP ROLE ${role}`).execute(db);
    await db.destroy();
  });
  // These two count for every store, so another test file must not find them.
  beforeEach(() => sql`DELETE FROM feature_settings`.execute(db));
  afterAll(() => sql`DELETE FROM feature_settings`.execute(db));

  const changes = async (shop: ErasableShop | null) =>
    (
      await sql<Record<string, unknown>>`SELECT operator, reason, action, subject, old_value, new_value
        FROM operator_changes WHERE shop_id IS NOT DISTINCT FROM ${shop?.shopId ?? null}::text ORDER BY change_id`.execute(
        db,
      )
    ).rows;

  it('keeps an exception per store and feature, and writes who changed what and why', async () => {
    const [shop, other] = [await createErasableShop(db), await createErasableShop(db)];
    expect(await board.read(shop.shopId)).toEqual(NONE);
    const set = (allowed: boolean, endsAt: string | null) =>
      board.setException(by, shop.shopId, { name: 'm5.logo-later', exception: { allowed, endsAt } });
    expect(await set(true, '2027-01-31T00:00:00.000Z')).toBe('changed');
    expect(await set(true, '2027-01-31T00:00:00.000Z')).toBe('unchanged');
    const [first] = Object.values((await board.read(shop.shopId)).exceptions);
    expect(first).toMatchObject({ allowed: true, places: null });
    expect(Date.parse(first?.endsAt ?? '')).toBe(Date.parse('2027-01-31T00:00:00.000Z'));
    expect(await set(false, null)).toBe('changed');
    const off = { allowed: false, places: null, endsAt: null };
    expect(await board.read(shop.shopId)).toEqual({ ...NONE, exceptions: { 'm5.logo-later': off } });
    expect(await board.read(other.shopId)).toEqual(NONE);
    for (const result of ['changed', 'unchanged'])
      expect(await board.setException(by, shop.shopId, { name: 'm5.logo-later', exception: null })).toBe(result);
    expect(await board.read(shop.shopId)).toEqual(NONE);
    const line = { ...by, action: 'store_exception', subject: 'm5.logo-later' };
    expect(await changes(shop)).toEqual([
      { ...line, old_value: null, new_value: first },
      { ...line, old_value: first, new_value: off },
      { ...line, old_value: off, new_value: null },
    ]);
  });

  it('keeps a number of products of its own, where no number means no limit', async () => {
    const shop = await createErasableShop(db);
    for (const places of [25, null]) {
      const exception = { places, endsAt: null };
      expect(await board.setException(by, shop.shopId, { name: 'included-products', exception })).toBe('changed');
      expect((await board.read(shop.shopId)).exceptions).toEqual({
        'included-products': { allowed: true, ...exception },
      });
    }
    for (const places of [0, 1001, 1.5])
      await expect(
        board.setException(by, shop.shopId, { name: 'included-products', exception: { places, endsAt: null } }),
      ).rejects.toThrow();
  });

  it('sets who gets a feature for all stores, and marks a test store for usage events too', async () => {
    const shop = await createErasableShop(db);
    const analytics = createStoreAnalyticsRepository(db);
    expect(await analytics.identity(shop.shopId)).toMatchObject({ testStore: false });
    expect(await board.setAudience(by, 'm5.copy-setup', 'plan')).toBe('unchanged');
    expect(await board.setAudience(by, 'm5.copy-setup', 'test_stores')).toBe('changed');
    expect(await board.setTestStore(by, shop.shopId, true)).toBe('changed');
    expect(await board.setTestStore(by, shop.shopId, true)).toBe('unchanged');
    expect(await board.read(shop.shopId)).toEqual({
      testStore: true,
      audiences: { 'm5.copy-setup': 'test_stores' },
      exceptions: {},
    });
    expect(await analytics.identity(shop.shopId)).toMatchObject({ testStore: true });
    expect((await board.list()).testStores).toContainEqual({ shopId: shop.shopId, shopDomain: shop.shopDomain });
    expect(await board.setTestStore(by, shop.shopId, false)).toBe('changed');
    expect(await analytics.identity(shop.shopId)).toMatchObject({ testStore: false });
    expect((await changes(null)).at(-1)).toEqual({
      ...by,
      action: 'feature_setting',
      subject: 'm5.copy-setup',
      old_value: 'plan',
      new_value: 'test_stores',
    });
    expect((await changes(shop)).map(({ old_value, new_value }) => [old_value, new_value])).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  it('changes nothing without its line in the log', async () => {
    const shop = await createErasableShop(db);
    for (const reason of ['', '  '])
      await expect(board.setTestStore({ ...by, reason }, shop.shopId, true)).rejects.toMatchObject({ code: '23514' });
    await expect(board.setTestStore({ ...by, operator: '' }, shop.shopId, true)).rejects.toMatchObject({
      code: '23514',
    });
    expect(await board.read(shop.shopId)).toEqual(NONE);
    expect(await changes(shop)).toEqual([]);
    for (const refused of ['DELETE FROM operator_changes', "UPDATE operator_changes SET reason='x'"])
      await expect(pool.query(refused)).rejects.toMatchObject({ code: '42501' });
  });

  it('logs the value that each of two changes at the same moment replaced', async () => {
    const shop = await createErasableShop(db);
    await Promise.all(
      [1, 2, 3, 4, 5].map((places) =>
        board.setException(by, shop.shopId, { name: 'included-products', exception: { places, endsAt: null } }),
      ),
    );
    const log = (await changes(shop)) as { old_value: { places: number } | null; new_value: { places: number } }[];
    expect(log).toHaveLength(5);
    // One chain: every value but the last was replaced once.
    const replaced = log.map((line) => line.old_value?.places).filter(Boolean);
    const last = (await board.read(shop.shopId)).exceptions['included-products']?.places;
    expect([...replaced, last].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('erases everything about a store with the store, and keeps it over a reinstall', async () => {
    const [shop, other] = [await createErasableShop(db), await createErasableShop(db)];
    const give = (each: ErasableShop) =>
      board.setException(by, each.shopId, { name: 'm5.logo-later', exception: { allowed: true, endsAt: null } });
    for (const each of [shop, other]) {
      await give(each);
      await board.setTestStore(by, each.shopId, true);
      await uninstallShop(db, each);
    }
    await reinstallShop(db, other);
    expect(await eraseShop(db, shop)).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    expect(await board.read(shop.shopId)).toEqual(NONE);
    expect(await changes(shop)).toEqual([]);
    expect((await board.read(other.shopId)).testStore).toBe(true);
    expect(await changes(other)).toHaveLength(2);
    // The dashboard may still show the store; a change then writes nothing.
    expect(await give(shop)).toBe('gone');
    expect(await board.setTestStore(by, randomUUID(), true)).toBe('gone');
    expect(await changes(shop)).toEqual([]);
  });

  it('never leaves a change behind an erasure that runs at the same moment', async () => {
    const [shop, erased] = [await createErasableShop(db), await createErasableShop(db)];
    for (const each of [shop, erased]) await uninstallShop(db, each);
    // A fence needs an erasure request; this one is borrowed.
    await eraseShop(db, erased);
    let late: Promise<unknown> = Promise.resolve();
    await db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM shops WHERE shop_id=${shop.shopId} FOR UPDATE`.execute(tx);
      late = board.setTestStore(by, shop.shopId, true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await sql`ALTER TABLE shop_privacy_fences DISABLE TRIGGER USER`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER erase_store_switches_shop_privacy`.execute(tx);
      await sql`INSERT INTO shop_privacy_fences (shop_id, installation_generation, source_inbox_id)
        SELECT ${shop.shopId}, 1, source_inbox_id FROM shop_privacy_fences WHERE shop_id=${erased.shopId}`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER USER`.execute(tx);
    });
    expect(await late).toBe('gone');
    expect(await board.read(shop.shopId)).toEqual(NONE);
  });
});
