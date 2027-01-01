import { type Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/client/database.js';
import { createStorePlanRepository, type SeenPlan } from '../src/repositories/store-plans.js';
import { createErasableShop, eraseShop, uninstallShop } from './support/erasable-shop.js';

describe.skipIf(!process.env.DATABASE_URL)('last known plan of a store', () => {
  let db: Kysely<Database>;
  let plans: ReturnType<typeof createStorePlanRepository>;
  beforeAll(() => {
    db = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL }));
    plans = createStorePlanRepository(db);
  });
  afterAll(async () => db?.destroy());
  const at = (hours: number) => new Date(Date.UTC(2026, 11, 28, hours)).toISOString();
  const seen = (plan: SeenPlan['plan'], paid: boolean, stopsAt: string | null = null): SeenPlan => ({
    plan,
    paid,
    stopsAt,
  });
  const row = async (shopId: string) =>
    (
      await sql<{
        plan: string;
        seen: Date;
      }>`SELECT plan, seen_at AS seen FROM store_plans WHERE shop_id=${shopId}`.execute(db)
    ).rows.map(({ plan, seen: at }) => [plan, new Date(at).toISOString()])[0];

  it('reports a change once, and never the first plan', async () => {
    const { shopId } = await createErasableShop(db);
    expect(await plans.see(shopId, seen('free', false), at(1))).toBeNull();
    const changes = await Promise.all(Array.from({ length: 5 }, () => plans.see(shopId, seen('pro', true), at(2))));
    expect(changes.filter(Boolean)).toEqual(['free']);
    expect(await row(shopId)).toEqual(['pro', at(2)]);
  });

  it('writes the same plan again after a day, and no older answer over a newer one', async () => {
    const { shopId } = await createErasableShop(db);
    await sql`UPDATE installation_generations SET activated_at=${at(0)} WHERE shop_id=${shopId}`.execute(db);
    await plans.see(shopId, seen('standard', true), at(1));
    await plans.see(shopId, seen('standard', true), at(20));
    expect(await row(shopId)).toEqual(['standard', at(1)]);
    await plans.see(shopId, seen('standard', true), at(26));
    expect(await row(shopId)).toEqual(['standard', at(26)]);
    expect(await plans.see(shopId, seen('free', false), at(25))).toBeNull();
    expect(await row(shopId)).toEqual(['standard', at(26)]);
  });

  it('goes with the erasure, and a late answer brings nothing back', async () => {
    const shop = await createErasableShop(db);
    await plans.see(shop.shopId, seen('pro', true), at(1));
    await uninstallShop(db, shop);
    await eraseShop(db, shop);
    expect(await row(shop.shopId)).toBeUndefined();
    expect(await plans.see(shop.shopId, seen('pro', true), at(2))).toBeNull();
    expect(await row(shop.shopId)).toBeUndefined();
  });

  it('keeps at once that a plan starts to cost money, without calling it another plan', async () => {
    const { shopId } = await createErasableShop(db);
    await plans.see(shopId, seen('pro', false), at(1));
    expect(await plans.see(shopId, seen('pro', true), at(2))).toBeNull();
    const { rows } = await sql`SELECT paid FROM store_plans WHERE shop_id=${shopId}`.execute(db);
    expect(rows).toEqual([{ paid: true }]);
  });

  it('claims each due store once, the longest unseen first, and no store that left or is erased', async () => {
    const [unseen, oldest, old, fresh, left, erased] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    for (const [{ shopId }, hours] of [
      [oldest, 90],
      [old, 30],
      [fresh, 2],
    ] as const)
      await plans.see(shopId, seen('pro', true), hoursAgo(hours));
    for (const shop of [left, erased]) await uninstallShop(db, shop);
    await eraseShop(db, erased);
    const mine = [unseen, oldest, old, fresh, left, erased].map(({ shopId }) => shopId);
    // Shops of other tests in this database are none of ours.
    await sql`UPDATE installation_generations SET plan_checked_at=now()
      WHERE NOT shop_id=ANY(${mine}::text[])`.execute(db);
    const claimed = async () => (await plans.claimLook())?.shopId;
    expect([await claimed(), await claimed()]).toEqual([unseen.shopId, oldest.shopId]);
    const other = createDatabase(new Pool({ connectionString: process.env.DATABASE_URL }));
    try {
      const both = await Promise.all([claimed(), createStorePlanRepository(other).claimLook()]);
      expect(both.filter(Boolean)).toHaveLength(1);
    } finally {
      await other.destroy();
    }
    expect(await claimed()).toBeUndefined();
    await sql`UPDATE installation_generations SET plan_checked_at=now()-interval '25 hours'
      WHERE shop_id=${old.shopId}`.execute(db);
    expect(await claimed(), 'a look that failed comes back a day later').toBe(old.shopId);
  });
});
