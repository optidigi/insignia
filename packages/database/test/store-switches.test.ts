import { randomUUID } from 'node:crypto';
import type { FeatureAudience, StoreException } from '@insignia/contracts';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSwitchboard, type OperatorChange, type Switchboard } from '../src/index.js';
import { createDashboardRepository } from '../src/repositories/dashboard.js';
import { createStoreAnalyticsRepository } from '../src/repositories/store-analytics.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import {
  createErasableShop,
  type ErasableShop,
  eraseShop,
  reinstallShop,
  uninstallShop,
} from './support/erasable-shop.js';
import { openTestDatabase } from './support/postgres.js';

const by = { operator: 'owner@example.com', reason: 'Asked for it' };
const MARK = { from: false, to: true };
const none = ({ shopId }: { shopId: string }) => ({
  shopId,
  testStore: false,
  developmentStore: false,
  audiences: {},
  paused: [],
  exceptions: {},
});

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
        GRANT INSERT, SELECT(change_id) ON operator_changes TO ${role};
        GRANT SELECT(shop_id, shop_domain, current_generation), UPDATE(updated_at) ON shops TO ${role};
        GRANT SELECT(shop_id, generation, development_store) ON installation_generations TO ${role};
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
    expect(await board.read(shop.shopId)).toEqual(none(shop));
    const name = 'm5.logo-later';
    const present = async () => (await board.read(shop.shopId)).exceptions[name] ?? null;
    const set = async (allowed: boolean, endsAt: string | null) =>
      board.setException(by, shop.shopId, { name, from: await present(), to: { allowed, endsAt } });
    expect(await set(true, '2027-01-31T00:00:00.000Z')).toEqual({ id: expect.any(String) });
    expect(await set(true, '2027-01-31T00:00:00.000Z')).toBe('unchanged');
    const [first] = Object.values((await board.read(shop.shopId)).exceptions);
    expect(first).toMatchObject({ allowed: true, places: null });
    expect(Date.parse(first?.endsAt ?? '')).toBe(Date.parse('2027-01-31T00:00:00.000Z'));
    expect(await set(false, null)).toEqual({ id: expect.any(String) });
    const off = { allowed: false, places: null, endsAt: null };
    expect(await board.read(shop.shopId)).toEqual({ ...none(shop), exceptions: { 'm5.logo-later': off } });
    expect(await board.read(other.shopId)).toEqual(none(other));
    const end = async () => board.setException(by, shop.shopId, { name, from: await present(), to: null });
    expect(await end()).toEqual({ id: expect.any(String) });
    expect(await end()).toBe('unchanged');
    expect(await board.read(shop.shopId)).toEqual(none(shop));
    const line = { ...by, action: 'store_exception', subject: 'm5.logo-later' };
    expect(await changes(shop)).toEqual([
      { ...line, old_value: null, new_value: first },
      { ...line, old_value: first, new_value: off },
      { ...line, old_value: off, new_value: null },
    ]);
  });

  it('keeps a number of products of its own, where no number means no limit', async () => {
    const shop = await createErasableShop(db);
    const name = 'included-products';
    let from: StoreException | null = null;
    for (const places of [25, null]) {
      const to: StoreException = { allowed: true, places, endsAt: null };
      expect(await board.setException(by, shop.shopId, { name, from, to })).toEqual({ id: expect.any(String) });
      expect((await board.read(shop.shopId)).exceptions).toEqual({ [name]: to });
      from = to;
    }
    for (const places of [0, 1001, 1.5])
      await expect(board.setException(by, shop.shopId, { name, from, to: { places, endsAt: null } })).rejects.toThrow();
  });

  it('sets who gets a feature for all stores, and marks a test store for usage events too', async () => {
    const shop = await createErasableShop(db);
    const analytics = createStoreAnalyticsRepository(db);
    expect(await analytics.identity(shop.shopId)).toMatchObject({ testStore: false });
    expect(await board.setAudience(by, 'm5.copy-setup', { from: 'plan', to: 'plan', paused: false })).toBe('unchanged');
    expect(await board.setAudience(by, 'm5.copy-setup', { from: 'plan', to: 'test_stores', paused: false })).toEqual({
      id: expect.any(String),
    });
    expect(await board.setTestStore(by, shop.shopId, MARK)).toEqual({ id: expect.any(String) });
    expect(await board.setTestStore(by, shop.shopId, { from: true, to: true })).toBe('unchanged');
    expect(await board.read(shop.shopId)).toEqual({
      ...none(shop),
      testStore: true,
      audiences: { 'm5.copy-setup': 'test_stores' },
    });
    expect(await analytics.identity(shop.shopId)).toMatchObject({ testStore: true });
    expect(await board.setTestStore(by, shop.shopId, { from: true, to: false })).toEqual({ id: expect.any(String) });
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

  it('gives a feature to a share of stores, and keeps the number with it', async () => {
    const shop = await createErasableShop(db);
    const feature = 'm5.copy-setup';
    const read = async () => (await board.read(shop.shopId)).audiences;
    const stored = async () =>
      (await sql<Record<string, unknown>>`SELECT audience, share FROM feature_settings`.execute(db)).rows;
    const saved = { id: expect.any(String) };
    expect(await board.setAudience(by, feature, { from: 'plan', to: 10, paused: false })).toEqual(saved);
    expect([await read(), (await board.list()).audiences]).toEqual([{ [feature]: 10 }, { [feature]: 10 }]);
    expect(await board.setAudience(by, feature, { from: 10, to: 10, paused: false })).toBe('unchanged');
    expect(await board.setAudience(by, feature, { from: 10, to: 25, paused: false })).toEqual(saved);
    expect(await stored()).toEqual([{ audience: 'share', share: 25 }]);
    // Someone who still saw 10%.
    expect(await board.setAudience(by, feature, { from: 10, to: 'everyone', paused: false })).toBe('changed-meanwhile');
    expect(await board.setAudience(by, feature, { from: 25, to: 'everyone', paused: false })).toEqual(saved);
    expect(await stored()).toEqual([{ audience: 'everyone', share: null }]);
    expect((await changes(null)).slice(-3).map(({ old_value, new_value }) => [old_value, new_value])).toEqual([
      ['plan', 10],
      [10, 25],
      [25, 'everyone'],
    ]);
    for (const share of [0, 100, 1.5, -1])
      await expect(board.setAudience(by, feature, { from: 'everyone', to: share, paused: false })).rejects.toThrow();
    for (const values of ["'share', NULL", "'everyone', 10", "'nobody', NULL"])
      await expect(
        sql.raw(`INSERT INTO feature_settings VALUES ('m5.logo-later', ${values})`).execute(db),
      ).rejects.toMatchObject({ code: '23514' });
    expect(await read()).toEqual({ [feature]: 'everyone' });
    // A feature's page lists who gets it and its exceptions, of all stores and of no other feature.
    const { shopId } = shop;
    expect(
      await board.setException(by, shopId, { name: feature, from: null, to: { allowed: false, endsAt: null } }),
    ).toEqual(saved);
    expect(await board.setTestStore(by, shopId, { from: false, to: true })).toEqual(saved);
    expect(await board.setAudience(by, 'm5.logo-later', { from: 'plan', to: 'everyone', paused: false })).toEqual(
      saved,
    );
    expect(await createDashboardRepository(db).changes({ feature, atMost: 2 })).toMatchObject([
      { action: 'store_exception', about: feature, store: { id: shopId } },
      { action: 'feature_setting', about: feature, to: 'everyone', store: null },
    ]);
  });

  it('follows what Shopify says about a store, which gives no early access', async () => {
    const shop = await createErasableShop(db);
    const says = (developmentStore: boolean, generation = '1') =>
      createTenantRepository(db).keepDevelopmentStore(shop.shopId, generation, developmentStore);
    const isTest = async () => (await createStoreAnalyticsRepository(db).identity(shop.shopId))?.testStore;
    await says(true);
    expect(await isTest()).toBe(true);
    expect(await board.read(shop.shopId)).toMatchObject({ testStore: false, developmentStore: true });
    await says(false);
    expect(await isTest()).toBe(false);
    expect(await board.read(shop.shopId)).toMatchObject({ testStore: false, developmentStore: false });
    await says(true);
    await uninstallShop(db, shop);
    await says(false);
    expect(await isTest(), 'an installation that ended keeps its answer').toBe(true);
    await reinstallShop(db, shop);
    expect(await isTest(), 'until Shopify says something about the new one').toBe(true);
    await says(false, '2');
    expect(await isTest()).toBe(false);
  });

  it('keeps whether a store was a test store when it erases the rest', async () => {
    const [marked, development, merchant] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    const tenants = createTenantRepository(db);
    await board.setTestStore(by, marked.shopId, MARK);
    for (const [shop, answer] of [
      [marked, false],
      [development, true],
      [merchant, false],
    ] as const) {
      await tenants.keepDevelopmentStore(shop.shopId, '1', answer);
      await uninstallShop(db, shop);
      await eraseShop(db, shop);
    }
    const kept = async (shop: ErasableShop) =>
      (
        await sql<{ marked: boolean; kept: boolean | null }>`SELECT development_store AS kept,
          EXISTS (SELECT 1 FROM test_stores WHERE shop_id=${shop.shopId}) AS marked
          FROM installation_generations WHERE shop_id=${shop.shopId}`.execute(db)
      ).rows;
    expect(await kept(marked)).toEqual([{ marked: false, kept: true }]);
    expect(await kept(development)).toEqual([{ marked: false, kept: true }]);
    expect(await kept(merchant)).toEqual([{ marked: false, kept: false }]);
    await reinstallShop(db, marked);
    expect(await createStoreAnalyticsRepository(db).identity(marked.shopId)).toMatchObject({ testStore: true });
  });

  it('changes nothing without its line in the log', async () => {
    const shop = await createErasableShop(db);
    for (const reason of ['', '  '])
      await expect(board.setTestStore({ ...by, reason }, shop.shopId, MARK)).rejects.toMatchObject({ code: '23514' });
    await expect(board.setTestStore({ ...by, operator: '' }, shop.shopId, MARK)).rejects.toMatchObject({
      code: '23514',
    });
    expect(await board.read(shop.shopId)).toEqual(none(shop));
    expect(await changes(shop)).toEqual([]);
    for (const refused of ['DELETE FROM operator_changes', "UPDATE operator_changes SET reason='x'"])
      await expect(pool.query(refused)).rejects.toMatchObject({ code: '42501' });
  });

  it('takes one of several changes at the same moment, and refuses the others', async () => {
    const shop = await createErasableShop(db);
    let chosen: FeatureAudience = 'plan';
    const kinds: Record<string, (attempt: number) => Promise<OperatorChange>> = {
      number: (places) =>
        board.setException(by, shop.shopId, { name: 'included-products', from: null, to: { places, endsAt: null } }),
      'test store': () => board.setTestStore(by, shop.shopId, MARK),
      audience: (attempt) => board.setAudience(by, 'm5.copy-setup', { from: 'plan', to: attempt, paused: false }),
      share: (attempt) => board.setAudience(by, 'm5.copy-setup', { from: chosen, to: attempt + 50, paused: false }),
    };
    for (const [kind, change] of Object.entries(kinds)) {
      const before = (await changes(shop)).length + (await changes(null)).length;
      chosen = (await board.read(shop.shopId)).audiences['m5.copy-setup'] ?? 'plan';
      const results = await Promise.all([1, 2, 3, 4, 5].map(change));
      expect(results.filter((result) => typeof result === 'object').length, kind).toBe(1);
      expect(results.filter((result) => result === 'changed-meanwhile').length, kind).toBe(4);
      expect((await changes(shop)).length + (await changes(null)).length, kind).toBe(before + 1);
    }
  });

  it('erases everything about a store with the store, and keeps it over a reinstall', async () => {
    const [shop, other] = [await createErasableShop(db), await createErasableShop(db)];
    const give = (each: ErasableShop) =>
      board.setException(by, each.shopId, {
        name: 'm5.logo-later',
        from: null,
        to: { allowed: true, endsAt: null },
      });
    for (const each of [shop, other]) {
      await give(each);
      await board.setTestStore(by, each.shopId, MARK);
      await uninstallShop(db, each);
    }
    await reinstallShop(db, other);
    expect(await eraseShop(db, shop)).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    // Its mark is kept as what Shopify said.
    expect(await board.read(shop.shopId)).toEqual({ ...none(shop), developmentStore: true });
    expect(await changes(shop)).toEqual([]);
    expect((await board.read(other.shopId)).testStore).toBe(true);
    expect(await changes(other)).toHaveLength(2);
    // The dashboard may still show the store; a change then writes nothing.
    expect(await give(shop)).toBe('gone');
    expect(await board.setTestStore(by, randomUUID(), MARK)).toBe('gone');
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
      late = board.setTestStore(by, shop.shopId, MARK);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await sql`ALTER TABLE shop_privacy_fences DISABLE TRIGGER USER`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER erase_store_switches_shop_privacy`.execute(tx);
      await sql`INSERT INTO shop_privacy_fences (shop_id, installation_generation, source_inbox_id)
        SELECT ${shop.shopId}, 1, source_inbox_id FROM shop_privacy_fences WHERE shop_id=${erased.shopId}`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER USER`.execute(tx);
    });
    expect(await late).toBe('gone');
    expect(await board.read(shop.shopId)).toEqual(none(shop));
  });
});
