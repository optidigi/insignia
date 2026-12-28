import { type Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/client/database.js';
import { createStorePlanRepository } from '../src/repositories/store-plans.js';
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
  const row = async (shopId: string) =>
    (
      await sql<{
        plan: string;
        seen: Date;
      }>`SELECT plan, seen_at AS seen FROM store_plans WHERE shop_id=${shopId}`.execute(db)
    ).rows.map(({ plan, seen }) => [plan, new Date(seen).toISOString()])[0];

  it('reports a change once, and never the first plan', async () => {
    const { shopId } = await createErasableShop(db);
    expect(await plans.see(shopId, 'free', at(1))).toBeNull();
    const changes = await Promise.all(Array.from({ length: 5 }, () => plans.see(shopId, 'pro', at(2))));
    expect(changes.filter(Boolean)).toEqual(['free']);
    expect(await row(shopId)).toEqual(['pro', at(2)]);
  });

  it('writes the same plan again after a day, and no older answer over a newer one', async () => {
    const { shopId } = await createErasableShop(db);
    await plans.see(shopId, 'standard', at(1));
    await plans.see(shopId, 'standard', at(20));
    expect(await row(shopId)).toEqual(['standard', at(1)]);
    await plans.see(shopId, 'standard', at(26));
    expect(await row(shopId)).toEqual(['standard', at(26)]);
    expect(await plans.see(shopId, 'free', at(25))).toBeNull();
    expect(await row(shopId)).toEqual(['standard', at(26)]);
  });

  it('goes with the erasure, and a late answer brings nothing back', async () => {
    const shop = await createErasableShop(db);
    await plans.see(shop.shopId, 'pro', at(1));
    await uninstallShop(db, shop);
    await eraseShop(db, shop);
    expect(await row(shop.shopId)).toBeUndefined();
    expect(await plans.see(shop.shopId, 'pro', at(2))).toBeNull();
    expect(await row(shop.shopId)).toBeUndefined();
  });
});
