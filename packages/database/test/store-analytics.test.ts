import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDurableCore } from '../src/index.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createMerchantPreferencesRepository } from '../src/repositories/merchant-preferences.js';
import { createShopifyWebhookRepository } from '../src/repositories/shopify-webhooks.js';
import { createStoreAnalyticsRepository } from '../src/repositories/store-analytics.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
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

  const tenants = () => createTenantRepository(db);
  async function createShop() {
    const shopId = randomUUID();
    const shopDomain = `s${shopId.replaceAll('-', '')}.myshopify.com`;
    const shopifyShopId = BigInt(`0x${shopId.replaceAll('-', '').slice(0, 12)}`).toString();
    await db
      .transaction()
      .execute((tx) =>
        tenants().createShop(tx, { shopId, shopDomain, shopifyShopId, externalInstallationId: 'installation-1' }),
      );
    return { shopId, shopDomain, shopifyShopId };
  }
  type Shop = Awaited<ReturnType<typeof createShop>>;
  const uninstall = (shop: Shop, generation = '1') =>
    db.transaction().execute((tx) => tenants().deactivateCurrent(tx, shop.shopId, generation));
  const reinstall = (shop: Shop, generation = '2') =>
    db.transaction().execute((tx) => tenants().startInstallation(tx, shop.shopId, `installation-${generation}`));
  async function erase(shop: Shop) {
    const inbox = await createShopifyWebhookRepository(db).receive({
      shopDomain: shop.shopDomain,
      topic: 'shop/redact',
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ shop_id: shop.shopifyShopId, shop_domain: shop.shopDomain })),
    });
    return createCustomerPrivacyRepository(db).processInbox(inbox.id);
  }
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
    expect(all[0]).toMatchObject({ plan: null, shopDomain: shop.shopDomain });
    expect(await idOf(await createShop())).not.toBe(all[0]?.analyticsId);
  });

  it('reports a plan change once, and never the first plan', async () => {
    const { shopId } = await createShop();
    await analytics.identity(shopId);
    expect(await analytics.changePlan(shopId, 'free')).toBeNull();
    const changes = await Promise.all(Array.from({ length: 5 }, () => analytics.changePlan(shopId, 'pro')));
    expect(changes.filter(Boolean)).toEqual(['free']);
    expect(await analytics.identity(shopId)).toMatchObject({ plan: 'pro' });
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

  it('gives the same ID when it is on again, and never reports a plan change from in between', async () => {
    const shop = await createShop();
    const id = await idOf(shop);
    await analytics.changePlan(shop.shopId, 'free');
    await setUsage(shop, false, '0');
    expect(await analytics.identity(shop.shopId)).toBeNull();
    await setUsage(shop, true, '1');
    expect(await idOf(shop)).toBe(id);
    expect(await analytics.changePlan(shop.shopId, 'pro')).toBeNull();
    expect(await analytics.changePlan(shop.shopId, 'free')).toBe('pro');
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

  it('the runbook turns statistics off for one store, and deletes its data only when asked', async () => {
    const runbook = await readFile(new URL('../../../deployment/m5-runtime/README.md', import.meta.url), 'utf8');
    const block = /```sql\n(BEGIN;\nINSERT INTO merchant_preferences[\s\S]*?COMMIT;)\n```/.exec(runbook)![1]!;
    const deletion = /-- Only when[\s\S]*(?=COMMIT;)/.exec(block)![0];
    const [shop, other] = [await createShop(), await createShop()];
    const [id, otherId] = [await idOf(shop), await idOf(other)];
    const owner = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    const run = (text: string) => owner.query(text.replaceAll('<shopId>', shop.shopId));
    const choice = async () =>
      (
        await sql`SELECT usage_statistics AS on, usage_statistics_version::int AS version FROM merchant_preferences
          WHERE shop_id=${shop.shopId}`.execute(db)
      ).rows;
    try {
      await analytics.changePlan(shop.shopId, 'pro');
      for (const each of [shop, other]) await analytics.countDesigner(each.shopDomain, 'opened');
      await run(block.replace(deletion, ''));
      expect(await choice()).toEqual([{ on: false, version: 1 }]);
      expect(await analytics.identity(shop.shopId)).toBeNull();
      expect(await days(shop)).toEqual([]);
      expect(
        (await sql`SELECT analytics_id::text, plan FROM store_analytics WHERE shop_id=${shop.shopId}`.execute(db)).rows,
      ).toEqual([{ analytics_id: id, plan: null }]);
      expect(await deletions()).toEqual([]);

      await run(block);
      expect(await choice()).toEqual([{ on: false, version: 2 }]);
      expect(await deletions()).toEqual([id]);
      expect(await analytics.identity(shop.shopId)).toBeNull();
      expect(await idOf(other)).toBe(otherId);
      expect(await days(other)).toHaveLength(1);
    } finally {
      await owner.end();
    }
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
      for (const refused of [
        'DELETE FROM store_analytics',
        "UPDATE store_analytics SET plan='pro'",
        'INSERT INTO analytics_deletions VALUES (gen_random_uuid())',
        'SELECT overlays FROM merchant_preferences',
        'UPDATE merchant_preferences SET usage_statistics=true',
        "UPDATE designer_days SET counts='{}'",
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
