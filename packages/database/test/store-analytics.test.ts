import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDurableCore } from '../src/index.js';
import { createMerchantPreferencesRepository } from '../src/repositories/merchant-preferences.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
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

describe.runIf(Boolean(process.env.DATABASE_URL))('store analytics', { timeout: 30_000 }, () => {
  let db: Awaited<ReturnType<typeof openTestDatabase>>;
  let analytics: ReturnType<typeof createStoreAnalyticsRepository>;
  beforeAll(async () => {
    db = await openTestDatabase();
    analytics = createStoreAnalyticsRepository(db);
  });
  afterAll(async () => db?.destroy());
  beforeEach(() => sql`DELETE FROM analytics_deletions`.execute(db));

  const createShop = () => createErasableShop(db);
  type Shop = ErasableShop;
  const uninstall = (shop: Shop) => uninstallShop(db, shop);
  const reinstall = (shop: Shop) => reinstallShop(db, shop);
  const erase = (shop: Shop) => eraseShop(db, shop);
  const idOf = async (shop: Shop) => (await analytics.identity(shop.shopId))?.analyticsId;
  const deletions = async () =>
    (await sql<{ analytics_id: string }>`SELECT analytics_id::text FROM analytics_deletions`.execute(db)).rows.map(
      (row) => row.analytics_id,
    );
  const makeDue = () => sql`UPDATE analytics_deletions SET next_attempt_at=clock_timestamp()`.execute(db);

  it('gives a store one random ID, also when several processes ask at once', async () => {
    const shop = await createShop();
    const all = await Promise.all(Array.from({ length: 8 }, () => analytics.identity(shop.shopId)));
    expect(new Set(all.map((entry) => `${entry?.analyticsId}:${entry?.secret.toString('hex')}`)).size).toBe(1);
    expect(all[0]?.secret).toHaveLength(32);
    expect(all[0]).toMatchObject({ plan: null, testStore: false });
    expect(await idOf(await createShop())).not.toBe(all[0]?.analyticsId);
  });

  it('finds the store of a webhook, and none for an unknown one', async () => {
    const shop = await createShop();
    const { id } = await createShopifyWebhookRepository(db).receive({
      shopDomain: shop.shopDomain,
      topic: 'orders/create',
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from('{}'),
    });
    expect(await analytics.inboxShopId(id)).toBe(shop.shopId);
    expect(await analytics.inboxShopId(randomUUID())).toBeNull();
  });

  it('erases the row and leaves a deletion that names only the analytics ID', async () => {
    const shop = await createShop();
    const id = await idOf(shop);
    await uninstall(shop);
    expect(await idOf(shop)).toBe(id);
    expect(await erase(shop)).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    expect(await deletions()).toEqual([id]);
    // A late event finds no identity and makes no new one.
    expect(await analytics.identity(shop.shopId)).toBeNull();
    expect(await deletions()).toEqual([id]);

    await reinstall(shop);
    expect(await idOf(shop)).not.toBe(id);
  });

  it('writes the deletion in the transaction of the erasure', async () => {
    const shop = await createShop();
    const id = await idOf(shop);
    await uninstall(shop);
    await sql`CREATE FUNCTION refuse_analytics_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused'; END $$`.execute(db);
    await sql`CREATE TRIGGER refuse_analytics_deletion BEFORE INSERT ON analytics_deletions
      FOR EACH ROW EXECUTE FUNCTION refuse_analytics_deletion()`.execute(db);
    try {
      await expect(erase(shop)).rejects.toThrow('refused');
    } finally {
      await sql`DROP FUNCTION refuse_analytics_deletion() CASCADE`.execute(db);
    }
    expect(await idOf(shop)).toBe(id);
    expect((await sql`SELECT 1 FROM shop_privacy_fences WHERE shop_id=${shop.shopId}`.execute(db)).rows).toEqual([]);
  });

  it('never makes an ID for a store whose erasure runs at the same moment', async () => {
    const [shop, erased] = [await createShop(), await createShop()];
    for (const each of [shop, erased]) await uninstall(each);
    // A fence needs an erasure request; this one is borrowed.
    await erase(erased);
    let finish = () => {};
    const erasing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started = () => {};
    const locked = new Promise<void>((resolve) => {
      started = resolve;
    });
    const erasure = db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM shops WHERE shop_id=${shop.shopId} FOR UPDATE`.execute(tx);
      started();
      await erasing;
      await sql`ALTER TABLE shop_privacy_fences DISABLE TRIGGER USER`.execute(tx);
      await sql`INSERT INTO shop_privacy_fences (shop_id, installation_generation, source_inbox_id)
        SELECT ${shop.shopId}, 1, source_inbox_id FROM shop_privacy_fences
        WHERE shop_id=${erased.shopId}`.execute(tx);
      await sql`ALTER TABLE shop_privacy_fences ENABLE TRIGGER USER`.execute(tx);
    });
    await locked;
    // It gives up when the erasure holds the shop for longer, which loses the event.
    const late = analytics.identity(shop.shopId).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish();
    await erasure;
    expect(await late).toBeNull();
    expect(await analytics.identity(shop.shopId)).toBeNull();
  });

  it('says which features the store has now: by plan, setting and exception, and nothing without a known plan', async () => {
    const [shop, marked, development] = [await createShop(), await createShop(), await createShop()];
    const featuresOf = async ({ shopId }: Shop) => (await analytics.identity(shopId))?.features?.sort();
    const onPlan = ({ shopId }: Shop, plan: string) =>
      sql`INSERT INTO store_plans (shop_id, plan, seen_at) VALUES (${shopId}, ${plan}, now())
        ON CONFLICT (shop_id) DO UPDATE SET plan=EXCLUDED.plan`.execute(db);
    const except = (allowed: boolean, ends: string | null) =>
      sql`INSERT INTO store_exceptions (shop_id, name, allowed, ends_at)
        VALUES (${shop.shopId}, 'm5.logo-later', ${allowed}, now() + ${ends}::interval)
        ON CONFLICT (shop_id, name) DO UPDATE SET allowed=EXCLUDED.allowed, ends_at=EXCLUDED.ends_at`.execute(db);
    const all = ['m5.copy-setup', 'm5.logo-later', 'm5.production-tools'];

    await except(true, null);
    expect(await analytics.identity(shop.shopId)).toMatchObject({ plan: null, features: null });
    await onPlan(shop, 'none');
    expect(await analytics.identity(shop.shopId)).toMatchObject({ plan: 'none', features: null });
    await onPlan(shop, 'standard');
    expect(await featuresOf(shop)).toEqual(['m5.logo-later']);
    await except(true, '-1 second');
    expect(await featuresOf(shop)).toEqual([]);
    await onPlan(shop, 'pro');
    expect(await featuresOf(shop)).toEqual(all);
    await except(false, '1 hour');
    expect(await featuresOf(shop)).toEqual(['m5.copy-setup', 'm5.production-tools']);

    await sql`INSERT INTO test_stores VALUES (${marked.shopId})`.execute(db);
    await createTenantRepository(db).keepDevelopmentStore(development.shopId, '1', true);
    for (const store of [marked, development]) await onPlan(store, 'free');
    await sql`INSERT INTO feature_settings VALUES ('m5.copy-setup', 'test_stores')`.execute(db);
    try {
      expect(await featuresOf(marked)).toEqual(['m5.copy-setup']);
      // Only our own mark gives early access.
      expect(await analytics.identity(development.shopId)).toMatchObject({ testStore: true, features: [] });
    } finally {
      await sql`DELETE FROM feature_settings`.execute(db);
    }
  });

  const setUsage = (shop: Shop, usageStatistics: boolean, expectedVersion: string) =>
    createMerchantPreferencesRepository(db).save(shop.shopId, shop.shopDomain, {
      action: 'usageStatistics',
      authority: 'a'.repeat(64),
      expectedVersion,
      usageStatistics,
    });

  it('makes no row while the store has usage statistics off, and starts one when it is on', async () => {
    const shop = await createShop();
    expect((await setUsage(shop, false, '0'))?.usageStatistics).toBe(false);
    expect(await analytics.identity(shop.shopId)).toBeNull();
    const rows = sql`SELECT 1 FROM store_analytics WHERE shop_id=${shop.shopId}`;
    expect((await rows.execute(db)).rows).toEqual([]);
    expect(await setUsage(shop, true, '0')).toBeNull();
    expect((await setUsage(shop, true, '1'))?.usageStatisticsVersion).toBe('2');
    expect(await idOf(shop)).toBeTruthy();
  });

  it('gives the same ID when it is on again', async () => {
    const shop = await createShop();
    const id = await idOf(shop);
    await setUsage(shop, false, '0');
    expect(await analytics.identity(shop.shopId)).toBeNull();
    await setUsage(shop, true, '1');
    expect(await idOf(shop)).toBe(id);
  });

  it('keeps the ID of a store that came back before its erasure', async () => {
    const shop = await createShop();
    const id = await idOf(shop);
    await uninstall(shop);
    await reinstall(shop);
    await erase(shop);
    expect(await idOf(shop)).toBe(id);
    expect(await deletions()).toEqual([]);
  });

  it('starts a deletion a day later, retries with a longer wait and ends it only when confirmed', async () => {
    const shop = await createShop();
    const id = await idOf(shop);
    await uninstall(shop);
    await erase(shop);
    const wait = async () =>
      Number(
        (
          await sql<{ minutes: string }>`SELECT round(extract(epoch FROM next_attempt_at-clock_timestamp())/60)::text
            AS minutes FROM analytics_deletions`.execute(db)
        ).rows[0]?.minutes,
      );
    expect(await wait()).toBe(24 * 60);
    expect(await analytics.claimDeletion()).toBeNull();
    for (const minutes of [5, 10, 20]) {
      await makeDue();
      const claims = await Promise.all([analytics.claimDeletion(), analytics.claimDeletion()]);
      expect(claims.filter(Boolean)).toEqual([{ analyticsId: id, personUuid: null }]);
      expect(await wait()).toBe(minutes);
    }
    const personUuid = randomUUID();
    await analytics.rememberDeletedPerson(id!, personUuid);
    await analytics.settleDeletion(id!, 'deleting');
    expect(await wait()).toBe(24 * 60);
    await makeDue();
    expect(await analytics.claimDeletion()).toEqual({ analyticsId: id, personUuid });
    await analytics.settleDeletion(id!, 'gone');
    expect(await deletions()).toEqual([]);
  });

  it('the dashboard turns statistics off for one store only, and deletes its history only when asked', async () => {
    const [shop, other] = [await createShop(), await createShop()];
    const [id, otherId] = [await idOf(shop), await idOf(other)];
    const turnOff = (erase: boolean) => sql`SELECT turn_statistics_off(${shop.shopId}, ${erase})`.execute(db);
    for (const each of [shop, other]) await analytics.countDesigner(each.shopDomain, 'opened');

    await turnOff(false);
    expect(await analytics.identity(shop.shopId)).toBeNull();
    expect(await days(shop)).toEqual([]);
    expect(await deletions()).toEqual([]);

    await turnOff(true);
    expect(await deletions()).toEqual([id]);
    expect(await idOf(other)).toBe(otherId);
    expect(await days(other)).toHaveLength(1);
  });

  const days = async (shop: Shop) =>
    (
      await sql<{ today: boolean; counts: unknown }>`
        SELECT day=(clock_timestamp() AT TIME ZONE 'UTC')::date AS today, counts FROM designer_days
        WHERE shop_id=${shop.shopId} ORDER BY day`.execute(db)
    ).rows;
  const finish = (shop: Shop) => sql`UPDATE designer_days SET day=day-1 WHERE shop_id=${shop.shopId}`.execute(db);

  it('adds up reports of the Designer that arrive together, per store and UTC day', async () => {
    const [shop, other] = [await createShop(), await createShop()];
    await Promise.all([
      ...Array.from({ length: 20 }, () => analytics.countDesigner(shop.shopDomain, 'opened')),
      ...Array.from({ length: 5 }, () => analytics.countDesigner(shop.shopDomain, 'added_to_cart')),
      analytics.countDesigner(other.shopDomain, 'opened'),
      analytics.countDesigner('unknown.myshopify.com', 'opened'),
    ]);
    expect(await days(shop)).toEqual([{ today: true, counts: { opened: 20, added_to_cart: 5 } }]);
    expect(await days(other)).toEqual([{ today: true, counts: { opened: 1 } }]);
  });

  it('gives a finished day to one worker, and never the present day', async () => {
    const shop = await createShop();
    await sql`DELETE FROM designer_days`.execute(db);
    await analytics.countDesigner(shop.shopDomain, 'opened');
    // Shortly after midnight yesterday still waits, so this moves it two days back.
    await finish(shop);
    await finish(shop);
    await analytics.countDesigner(shop.shopDomain, 'left_artwork');
    const taken = await Promise.all(Array.from({ length: 6 }, () => analytics.takeDesignerDay()));
    expect(taken.filter(Boolean)).toMatchObject([{ shopId: shop.shopId, counts: { opened: 1 } }]);
    expect(taken.find(Boolean)?.day).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(await analytics.takeDesignerDay()).toBeNull();
    expect(await days(shop)).toEqual([{ today: true, counts: { left_artwork: 1 } }]);
  });

  it('removes the waiting counts when statistics are turned off, and counts nothing until they are on', async () => {
    const shop = await createShop();
    await analytics.countDesigner(shop.shopDomain, 'opened');
    const late = Promise.all(Array.from({ length: 8 }, () => analytics.countDesigner(shop.shopDomain, 'opened')));
    await db.transaction().execute((tx) =>
      createMerchantPreferencesRepository(tx).save(shop.shopId, shop.shopDomain, {
        action: 'usageStatistics',
        authority: 'a'.repeat(64),
        expectedVersion: '0',
        usageStatistics: false,
      }),
    );
    await late;
    await analytics.countDesigner(shop.shopDomain, 'opened');
    expect(await days(shop)).toEqual([]);
    await setUsage(shop, true, '1');
    await analytics.countDesigner(shop.shopDomain, 'opened');
    expect(await days(shop)).toEqual([{ today: true, counts: { opened: 1 } }]);
  });

  it('erases the counts with the store, and takes no report after it', async () => {
    const shop = await createShop();
    await analytics.countDesigner(shop.shopDomain, 'opened');
    await uninstall(shop);
    await erase(shop);
    expect(await days(shop)).toEqual([]);
    await analytics.countDesigner(shop.shopDomain, 'opened');
    expect(await days(shop)).toEqual([]);
  });

  it('lets the worker role of queue-roles.sql do its part and no more', async () => {
    const role = `analytics_worker_${randomUUID().replaceAll('-', '')}`;
    const grants = (await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8'))
      .split('-- Existing M3 uninstall/credential consumers, through the reviewed durable repositories.')[1]!
      .replace(/\nCOMMIT;\s*$/, '')
      .replaceAll('insignia_queue_consume', role);
    const owner = new Pool({ connectionString: process.env.DATABASE_URL });
    await owner.query(`CREATE ROLE ${role} NOLOGIN`);
    await owner.query(grants);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, options: `-c role=${role}` });
    const worker = createDurableCore(pool);
    try {
      const shop = await createShop();
      const id = (await worker.storeAnalytics.identity(shop.shopId))?.analyticsId;
      await createTenantRepository(db).keepDevelopmentStore(shop.shopId, '1', true);
      expect(await worker.storeAnalytics.identity(shop.shopId)).toMatchObject({ testStore: true });
      await expect(worker.tenants.keepDevelopmentStore(shop.shopId, '1', false)).rejects.toMatchObject({
        code: '42501',
      });
      await sql`INSERT INTO store_plans (shop_id, plan, seen_at) VALUES (${shop.shopId}, 'pro', now())`.execute(db);
      const features = ['m5.logo-later', 'm5.copy-setup', 'm5.production-tools'];
      expect(await worker.storeAnalytics.identity(shop.shopId)).toMatchObject({ features });
      // As before migration 119: the event still goes out, without the features.
      await owner.query(`REVOKE SELECT ON feature_settings, store_exceptions FROM ${role}`);
      expect(await worker.storeAnalytics.identity(shop.shopId)).toMatchObject({ analyticsId: id, features: null });
      const migration = await readFile(
        new URL('../migrations/20261231000700_worker_store_switches.sql', import.meta.url),
        'utf8',
      );
      const [up, down] = migration.replaceAll('insignia_queue_consume', role).split('-- migrate:down') as [
        string,
        string,
      ];
      await owner.query(up);
      expect(await worker.storeAnalytics.identity(shop.shopId)).toMatchObject({ features });
      await owner.query(down);
      expect(await worker.storeAnalytics.identity(shop.shopId)).toMatchObject({ features: null });
      await owner.query(up);
      for (const refused of [
        'DELETE FROM store_analytics',
        "UPDATE feature_settings SET audience='everyone'",
        "INSERT INTO store_exceptions (shop_id, name, allowed) VALUES ('any', 'm5.logo-later', true)",
        'DELETE FROM store_exceptions',
        'SELECT 1 FROM operator_changes',
        "UPDATE store_plans SET plan='pro'",
        'INSERT INTO analytics_deletions VALUES (gen_random_uuid())',
        'SELECT overlays FROM merchant_preferences',
        'UPDATE merchant_preferences SET usage_statistics=true',
        "UPDATE designer_days SET counts='{}'",
        "INSERT INTO test_stores VALUES ('any')",
      ])
        await expect(pool.query(refused)).rejects.toMatchObject({ code: '42501' });
      await analytics.countDesigner(shop.shopDomain, 'opened');
      await finish(shop);
      await finish(shop);
      expect(await worker.storeAnalytics.takeDesignerDay()).not.toBeNull();
      await setUsage(shop, false, '0');
      expect(await worker.storeAnalytics.identity(shop.shopId)).toBeNull();
      await setUsage(shop, true, '1');
      await owner.query(`REVOKE SELECT(shop_id, usage_statistics) ON merchant_preferences FROM ${role}`);
      await expect(worker.storeAnalytics.identity(shop.shopId)).rejects.toMatchObject({ code: '42501' });
      await uninstall(shop);
      await erase(shop);
      await makeDue();
      expect(await worker.storeAnalytics.claimDeletion()).toEqual({ analyticsId: id, personUuid: null });
      await worker.storeAnalytics.rememberDeletedPerson(id!, randomUUID());
      await worker.storeAnalytics.settleDeletion(id!, 'deleting');
      await worker.storeAnalytics.settleDeletion(id!, 'gone');
      expect(await deletions()).toEqual([]);
    } finally {
      await worker.close();
      await owner.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      await owner.end();
    }
  });
});
