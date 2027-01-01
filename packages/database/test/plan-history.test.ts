import { LIST_PRICES, UNINSTALL_REASONS } from '@insignia/contracts';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/client/database.js';
import { createStorePlanRepository, type SeenPlan } from '../src/repositories/store-plans.js';
import { isTestStore } from '../src/repositories/test-store.js';
import { createUninstallReasonRepository } from '../src/repositories/uninstall-reasons.js';
import { type DashboardDatabase, openDashboardDatabase } from './support/dashboard-database.js';
import {
  createErasableShop,
  type ErasableShop,
  eraseShop,
  reinstallShop,
  uninstallShop,
} from './support/erasable-shop.js';
import { migrations } from './support/migrated-database.js';

const [up = '', down = ''] = (migrations.find(({ version }) => version === '20270101000200')?.source ?? '').split(
  '-- migrate:down',
);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe.runIf(Boolean(process.env.DATABASE_URL))('what stays of plans', { timeout: 30_000 }, () => {
  let database: DashboardDatabase;
  let db: Kysely<Database>;
  /** The dashboard's role. */
  let board: Kysely<Database>;
  let plans: ReturnType<typeof createStorePlanRepository>;
  let reasons: ReturnType<typeof createUninstallReasonRepository>;
  beforeAll(async () => {
    database = await openDashboardDatabase();
    db = database.db;
    board = createDatabase(database.pool);
    plans = createStorePlanRepository(db);
    reasons = createUninstallReasonRepository(db);
  }, 120_000);
  afterAll(() => database?.close());
  beforeEach(async () => {
    await sql`DELETE FROM plan_changes`.execute(db);
    await sql`DELETE FROM store_plans`.execute(db);
    await sql`UPDATE installation_generations SET uninstall_reason='other' WHERE deactivated_at IS NOT NULL`.execute(
      db,
    );
  });

  const from = Date.now() - 20 * DAY;
  const at = (hours: number) => new Date(from + hours * HOUR).toISOString();
  const see = (
    shop: ErasableShop,
    hours: number,
    plan: SeenPlan['plan'],
    paid: boolean,
    stopsAt: string | null = null,
  ) => plans.see(shop.shopId, { plan, paid, stopsAt }, at(hours));
  const says = (plan: string | null, paid: boolean | null) => plan && `${plan}${paid ? ', paid' : ''}`;
  const all = async <Row>(query: RawBuilder<Row>, by = db) => (await query.execute(by)).rows;
  const changes = async ({ shopId }: { shopId: string | null }) =>
    (
      await all(sql<{ from_plan: string; from_paid: boolean; to_plan: string; to_paid: boolean }>`
        SELECT * FROM plan_changes WHERE shop_id IS NOT DISTINCT FROM ${shopId} ORDER BY changed_at, from_paid`)
    ).map((row) => [says(row.from_plan, row.from_paid), says(row.to_plan, row.to_paid)]);
  /** The query of the contract. */
  const income = async (test: boolean) =>
    (
      await all(
        sql<{ income: string }>`
          WITH price(plan, amount) AS
            (VALUES ('standard', ${LIST_PRICES.standard}::numeric), ('pro', ${LIST_PRICES.pro}::numeric))
          SELECT coalesce(sum(CASE WHEN c.to_paid THEN coalesce(t.amount, 0) ELSE 0 END
            - CASE WHEN c.from_paid THEN coalesce(f.amount, 0) ELSE 0 END), 0) AS income
          FROM plan_changes c LEFT JOIN shops s ON s.shop_id=c.shop_id
          LEFT JOIN price t ON t.plan=c.to_plan LEFT JOIN price f ON f.plan=c.from_plan
          WHERE coalesce(c.test_store, ${isTestStore})=${test}`,
        board,
      )
    ).map((row) => Number(row.income))[0];

  it('keeps a real change once, and nothing when nothing changed', async () => {
    const shop = await createErasableShop(db);
    await see(shop, 1, 'none', false);
    await see(shop, 2, 'free', false);
    await Promise.all(Array.from({ length: 5 }, () => see(shop, 3, 'standard', true)));
    await see(shop, 30, 'standard', true);
    await see(shop, 60, 'pro', true);
    await see(shop, 59, 'free', false);
    await see(shop, 61, 'pro', false);
    await see(shop, 62, 'free', false);
    expect(await changes(shop)).toEqual([
      ['none', 'free'],
      ['free', 'standard, paid'],
      ['standard, paid', 'pro, paid'],
      ['pro, paid', 'pro'],
      ['pro', 'free'],
    ]);
  });

  it('ends the income of a paying store when it uninstalls, and starts it again when it comes back', async () => {
    const [paying, free] = [await createErasableShop(db), await createErasableShop(db)];
    await see(paying, 1, 'pro', true);
    await see(free, 1, 'free', false);
    for (const shop of [paying, free]) await uninstallShop(db, shop);
    expect(await changes(free)).toEqual([['none', 'free']]);
    const left = [
      ['none', 'pro, paid'],
      ['pro, paid', 'none'],
    ];
    expect(await changes(paying)).toEqual(left);
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    await plans.see(paying.shopId, { plan: 'standard', paid: true, stopsAt: null }, later(1));
    expect(await changes(paying), 'an answer that came after the uninstall').toEqual(left);
    await reinstallShop(db, paying);
    // Shopify lets a cancelled plan run to the end of its period.
    await plans.see(paying.shopId, { plan: 'standard', paid: true, stopsAt: later(9999) }, later(2));
    expect(await changes(paying)).toEqual([...left, ['none', 'standard, paid']]);
  });

  it('counts a store that comes back within the hour at its first answer, also when that is the same', async () => {
    const shop = await createErasableShop(db);
    const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();
    const same: SeenPlan = { plan: 'pro', paid: true, stopsAt: minutes(9999) };
    await plans.see(shop.shopId, same, minutes(-30));
    await uninstallShop(db, shop);
    await reinstallShop(db, shop);
    expect(await plans.see(shop.shopId, same, minutes(1)), 'no change of plan for the usage events').toBeNull();
    await plans.see(shop.shopId, same, minutes(2));
    expect(await changes(shop)).toEqual([
      ['none', 'pro, paid'],
      ['pro, paid', 'none'],
      ['none', 'pro, paid'],
    ]);
  });

  it('keeps the income of an erased store without anything that leads to it', async () => {
    const [real, test, stays] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    await sql`INSERT INTO test_stores VALUES (${test.shopId})`.execute(db);
    for (const shop of [real, test, stays]) await see(shop, 5, 'pro', true);
    await see(real, 9, 'standard', true);
    expect([await income(false), await income(true)]).toEqual([119.98, 69.99]);
    for (const shop of [real, test]) {
      await uninstallShop(db, shop);
      await eraseShop(db, shop);
    }
    expect([await income(false), await income(true)]).toEqual([69.99, 0]);
    expect(await changes(stays)).toEqual([['none', 'pro, paid']]);
    const rest = await all(sql<{ [column: string]: unknown }>`
      SELECT *, changed_at=date_trunc('day', changed_at, 'UTC') AS whole_day FROM plan_changes WHERE shop_id IS NULL`);
    expect(rest).toHaveLength(5);
    expect(rest.every((row) => row.whole_day)).toBe(true);
    expect(rest.map((row) => row.test_store).sort()).toEqual([false, false, false, true, true]);
    for (const { shopId, shopDomain, shopifyShopId } of [real, test])
      for (const trace of [shopId, shopDomain, shopifyShopId]) expect(JSON.stringify(rest)).not.toContain(trace);
  });

  it('starts anew for a store that comes back after its erasure', async () => {
    const shop = await createErasableShop(db);
    await see(shop, 1, 'pro', true);
    await uninstallShop(db, shop);
    await eraseShop(db, shop);
    // As a confirmed reinstall recovers it.
    await sql`UPDATE shops SET shop_domain=${shop.shopDomain}, shopify_shop_id=${shop.shopifyShopId}
      WHERE shop_id=${shop.shopId}`.execute(db);
    await reinstallShop(db, shop);
    await plans.see(shop.shopId, { plan: 'standard', paid: true, stopsAt: null }, new Date().toISOString());
    expect(await changes(shop)).toEqual([['none', 'standard, paid']]);
    expect(await changes({ shopId: null })).toHaveLength(2);
    expect(await income(false)).toBe(49.99);
  });

  it('knows until when a store pays that cancelled, and forgets it when the store goes on', async () => {
    const shop = await createErasableShop(db);
    const stops = async () =>
      (
        await all(
          sql<{ stops_at: Date }>`
            SELECT p.stops_at FROM store_plans p JOIN shops s ON s.shop_id=p.shop_id
            JOIN installation_generations i ON i.shop_id=s.shop_id AND i.generation=s.current_generation
            WHERE i.deactivated_at IS NULL AND p.paid AND p.stops_at>now() AND ${isTestStore}=false`,
          board,
        )
      ).map((row) => new Date(row.stops_at).toISOString());
    const end = new Date(Date.now() + 9 * DAY).toISOString();
    await see(shop, 1, 'pro', true);
    expect(await stops()).toEqual([]);
    await see(shop, 2, 'pro', true, end);
    expect(await stops()).toEqual([end]);
    await see(shop, 3, 'pro', true);
    expect(await stops()).toEqual([]);
    expect(await changes(shop), 'neither is a change of plan').toEqual([['none', 'pro, paid']]);
    await see(shop, 4, 'pro', true, end);
    await uninstallShop(db, shop);
    expect(await stops()).toEqual([]);
  });

  it('asks why a store left until Shopify knows it, and keeps that after the erasure', async () => {
    const [installed, left, other] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    // The daily look at the plan was just before it.
    await plans.claimLook();
    await sql`UPDATE installation_generations SET plan_checked_at=clock_timestamp()`.execute(db);
    expect(await reasons.claim()).toBeNull();
    await uninstallShop(db, left);
    const claimed = await reasons.claim();
    expect(claimed).toMatchObject({ shopId: left.shopId, generation: '1' });
    expect(claimed?.shopGid).toBe(`gid://shopify/Shop/${left.shopifyShopId}`);
    expect(Date.parse(claimed!.since)).toBeLessThanOrEqual(Date.now());
    expect(await reasons.claim(), 'not again at once').toBeNull();
    const wait = () =>
      sql`UPDATE installation_generations SET plan_checked_at=plan_checked_at-interval '7 hours'`.execute(db);
    await wait();
    await reinstallShop(db, left);
    expect(await reasons.claim(), 'also after it came back').toMatchObject({ shopId: left.shopId, generation: '1' });
    await reasons.keep(claimed!, 'too_expensive');
    await wait();
    expect(await reasons.claim()).toBeNull();
    await reasons.keep({ shopId: installed.shopId, generation: '1' }, 'support');

    await uninstallShop(db, other);
    await reasons.keep((await reasons.claim())!, 'features');
    await eraseShop(db, other);
    const gone = await createErasableShop(db);
    await uninstallShop(db, gone);
    await eraseShop(db, gone);
    expect(await reasons.claim(), 'an erased store').toBeNull();
    const kept = await all(
      sql<{ uninstall_reason: string | null }>`SELECT i.uninstall_reason FROM installation_generations i
        WHERE i.shop_id=ANY(${[installed, left, other, gone].map(({ shopId }) => shopId)}::text[]) ORDER BY 1`,
      board,
    );
    expect(kept.map((row) => row.uninstall_reason)).toEqual(['features', 'too_expensive', null, null, null]);
  });

  it('gives the dashboard all of it, with its own role', async () => {
    const [goes, left, erased, ours] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    await sql`INSERT INTO test_stores VALUES (${ours.shopId})`.execute(db);
    const end = new Date(Date.now() + 9 * DAY).toISOString();
    await sql`INSERT INTO plan_changes (changed_at, shop_id, to_plan, to_paid)
      VALUES (${at(0)}, ${goes.shopId}, 'standard', true)`.execute(db);
    await see(goes, 1, 'pro', true, end);
    await see(erased, 2, 'standard', true);
    await see(ours, 3, 'pro', false);
    for (const [shop, reason] of [
      [left, 'too_expensive'],
      [erased, 'features'],
    ] as const) {
      await uninstallShop(db, shop);
      await reasons.keep({ shopId: shop.shopId, generation: '1' }, reason);
    }
    await eraseShop(db, erased);

    const { facts } = database;
    const day = at(2).slice(0, 10);
    const found = await facts.planChanges();
    expect(found.map((change) => change.at)).toEqual(found.map((change) => change.at).sort());
    const [standard, pro] = [
      { to: 'standard', toPaid: true },
      { to: 'pro', toPaid: true },
    ];
    expect(found).toHaveLength(5);
    expect(found).toEqual(
      expect.arrayContaining([
        { at: at(0), storeId: goes.shopId, from: null, fromPaid: null, ...standard, test: false },
        { at: at(1), storeId: goes.shopId, from: 'standard', fromPaid: true, ...pro, test: false },
        { at: `${day}T00:00:00.000Z`, storeId: null, from: 'none', fromPaid: false, ...standard, test: false },
        { at: at(3), storeId: ours.shopId, from: 'none', fromPaid: false, to: 'pro', toPaid: false, test: true },
        expect.objectContaining({ storeId: null, from: 'standard', fromPaid: true, to: 'none', test: false }),
      ]),
    );
    const stores = new Map((await facts.stores()).map((store) => [store.id, [store.stopsAt, store.uninstallReason]]));
    expect([goes, left, ours].map(({ shopId }) => stores.get(shopId))).toEqual([
      [end, null],
      [null, 'too_expensive'],
      [null, null],
    ]);
    expect((await facts.erased()).map(({ uninstallReason }) => uninstallReason)).toContain('features');
  });

  it('takes only our own codes for a reason', async () => {
    const shop = await createErasableShop(db);
    await uninstallShop(db, shop);
    for (const reason of UNINSTALL_REASONS) await reasons.keep({ shopId: shop.shopId, generation: '1' }, reason);
    await expect(
      reasons.keep({ shopId: shop.shopId, generation: '1' }, 'it broke my shop' as 'other'),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('starts counting with the installed stores that have a plan, and goes on under the release before it', async () => {
    const [pro, none, unknown, gone] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    await sql`UPDATE installation_generations SET uninstall_reason=NULL`.execute(db);
    await database.owner.query(down);
    /** What release 47 writes. */
    const before = ({ shopId }: ErasableShop, plan: string, paid: boolean | null, seenAt = at(1)) =>
      sql`INSERT INTO store_plans (shop_id, plan, paid, seen_at) VALUES (${shopId}, ${plan}, ${paid}, ${seenAt})
        ON CONFLICT (shop_id) DO UPDATE SET plan=EXCLUDED.plan, paid=EXCLUDED.paid, seen_at=EXCLUDED.seen_at`.execute(
        db,
      );
    await before(pro, 'pro', true);
    await before(none, 'none', false);
    await before(unknown, 'pro', null);
    await before(gone, 'pro', true);
    await uninstallShop(db, gone);
    await database.owner.query(up);
    expect(await all(sql`SELECT shop_id, from_plan, to_plan FROM plan_changes`)).toEqual([
      { shop_id: pro.shopId, from_plan: null, to_plan: 'pro' },
    ]);
    const now = new Date().toISOString();
    await before(pro, 'standard', true, now);
    await before(none, 'free', false, now);
    expect(await changes(pro)).toEqual([
      [null, 'pro, paid'],
      ['pro, paid', 'standard, paid'],
    ]);
    expect(await changes(none)).toEqual([['none', 'free']]);
    await uninstallShop(db, pro);
    await eraseShop(db, pro);
    expect(await income(false)).toBe(0);
    await expect(database.owner.query(down)).rejects.toThrow('nobody knows the income');
  });
});
