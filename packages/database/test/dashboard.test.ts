import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countStarted, countStores } from '../../../apps/dashboard/src/data/analytics.ts';
import { createDatabase, type Database, withTransaction } from '../src/client/database.js';
import { createDashboardFacts, createSwitchboard, type DashboardFacts, type Switchboard } from '../src/index.js';
import { CONFIG_DRAFT_STORAGE_VERSION, createConfigRepositoryInternal } from '../src/repositories/config.js';
import { listConfiguredProducts } from '../src/repositories/config-summary.js';
import { markShopifyProductDeleted } from '../src/repositories/product-presence.js';
import { createPublicationRepository } from '../src/repositories/publication.js';
import { createTenantRepository } from '../src/repositories/tenant.js';
import {
  createErasableShop,
  type ErasableShop,
  eraseShop,
  reinstallShop,
  uninstallShop,
} from './support/erasable-shop.js';
import { migrate, migrations } from './support/migrated-database.js';

const by = { operator: 'owner@example.com', reason: 'Asked for it' };
/** Of two at the same moment, one is written. */
const expectOne = (both: unknown[]) =>
  expect(both).toEqual(expect.arrayContaining([{ id: expect.any(String) }, 'changed-meanwhile']));
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** A database of its own, because the facts are about every store, and the role as it is in production. */
describe.runIf(Boolean(process.env.DATABASE_URL))('the dashboard', { timeout: 30_000 }, () => {
  const name = `dashboard_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let owner: Pool;
  let db: Kysely<Database>;
  let pool: Pool;
  let facts: DashboardFacts;
  let board: Switchboard;
  let shop: ErasableShop;
  /** As a past that the guards on new rows don't allow. */
  async function past(statements: [string, unknown[]][]) {
    const client = await owner.connect();
    try {
      await client.query('SET session_replication_role=replica');
      for (const [text, values] of statements) await client.query(text, values);
    } finally {
      client.release(true);
    }
  }
  async function product(title: string, projection?: Record<string, string>) {
    const configId = randomUUID();
    const productId = String(Math.floor(Math.random() * 1e12) + 1);
    await createConfigRepositoryInternal(db).createConfig({
      shopId: shop.shopId,
      configId,
      externalProductId: productId,
      draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
      draftValue: { selectedSetup: { product: { title } }, methods: [], placements: [] },
    });
    if (!projection) return productId;
    const [revisionId, operationId] = [randomUUID(), randomUUID()];
    await createConfigRepositoryInternal(db).createRevision({
      shopId: shop.shopId,
      configId,
      revisionId,
      schemaVersion: 'm2-published-config-v1',
      publishedValue: {
        version: 'm2-published-config-v1',
        shopId: shop.shopId,
        productId,
        revisionId,
        shopCurrency: 'USD',
        methods: [],
        placements: [],
        productionOptions: [],
        pricingRules: [],
      },
    });
    await withTransaction(db, async (tx) => {
      const publication = createPublicationRepository(tx);
      await publication.request({
        shopId: shop.shopId,
        configId,
        operationId,
        revisionId,
        installationGeneration: '1',
        expectedProjection: projection,
      });
      await publication.acknowledge(shop.shopId, configId, operationId);
      await publication.observe({ shopId: shop.shopId, configId, operationId, projection });
      await publication.activate(shop.shopId, configId, operationId);
    });
    return productId;
  }

  beforeAll(async () => {
    const address = new URL(process.env.DATABASE_URL!);
    address.pathname = `/${name}`;
    admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE ${name}`);
    owner = new Pool({ connectionString: address.href, max: 4 });
    await migrate(owner, address.href);
    db = createDatabase(owner);
    const role = await readFile(
      new URL('../../../scripts/database/dashboard-role.sql', import.meta.url).pathname,
      'utf8',
    );
    // Twice: it is run again after each change of the file.
    await owner.query(role);
    await owner.query(role);
    const password = randomUUID();
    await owner.query(`ALTER ROLE insignia_dashboard PASSWORD '${password}'`);
    address.username = 'insignia_dashboard';
    address.password = password;
    pool = new Pool({ connectionString: address.href, max: 3 });
    facts = createDashboardFacts(pool);
    board = createSwitchboard(pool);
    shop = await createErasableShop(db);
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    await db?.destroy();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query('DROP ROLE IF EXISTS insignia_dashboard');
    await admin.end();
  });

  it('may read what the screens show and nothing private, and may write only its own changes', async () => {
    const { rows } = await pool.query<{ privilege: string; at: string }>(
      `SELECT p.privilege, c.relname||'.'||a.attname AS at FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
       CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p(privilege)
       WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped
         AND has_column_privilege(c.oid, a.attnum, p.privilege) ORDER BY 1, 2`,
    );
    const may = (privilege: string, skip = /^(feature_settings|store_exceptions|test_stores|store_group_members)\./) =>
      rows.filter((row) => row.privilege === privilege && !skip.test(row.at)).map(({ at }) => at);
    expect(
      may('SELECT').filter((at) => /envelope|secret|token|payload|hash|digest|key|draft|email|manifest/.test(at)),
    ).toEqual([]);
    expect(may('SELECT').filter((at) => at.startsWith('store_analytics.'))).toEqual([
      'store_analytics.analytics_id',
      'store_analytics.shop_id',
    ]);
    expect(may('UPDATE')).toEqual([
      'artwork_assets.cleanup_attempts',
      'artwork_assets.cleanup_failure',
      'artwork_assets.cleanup_review_at',
      'artwork_assets.quarantine_cleanup_attempts',
      'artwork_assets.quarantine_cleanup_failure',
      'artwork_assets.quarantine_cleanup_review_at',
      'purchase_discovery_skips.last_attempt_at',
      'purchase_discovery_skips.skipped_at',
      'shops.updated_at',
      'store_groups.name',
    ]);
    expect(may('INSERT')).toEqual([
      ...['action', 'group_name', 'new_value', 'old_value', 'operator', 'reason', 'shop_id', 'subject'].map(
        (column) => `operator_changes.${column}`,
      ),
      'store_groups.name',
    ]);
    expect(may('UPDATE', /^$/).filter((at) => at.startsWith('store_group_members.'))).toEqual([]);
    expect(may('REFERENCES', /^$/)).toEqual([]);
    const { rows: tables } = await pool.query(
      `SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v')
         AND has_table_privilege(oid, 'DELETE,TRUNCATE,TRIGGER') ORDER BY 1`,
    );
    expect(tables.map(({ relname }) => relname)).toEqual([
      'feature_settings',
      'store_exceptions',
      'store_group_members',
      'store_groups',
      'test_stores',
    ]);
    const { rows: functions } = await pool.query(
      `SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosecdef
         AND prorettype NOT IN ('trigger'::regtype,'event_trigger'::regtype) AND has_function_privilege(oid, 'EXECUTE')`,
    );
    expect(functions.map(({ proname }) => proname)).toEqual(['turn_statistics_off']);
    const { rows: limits } = await pool.query(
      `SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock`,
    );
    expect(limits).toEqual([{ statement: '5s', lock: '2s' }]);
  });

  it('is refused on tokens, ciphertext, payloads, designs and every other write', async () => {
    for (const statement of [
      'SELECT access_envelope FROM shop_credentials',
      'SELECT private_envelope FROM signing_keys',
      'SELECT secret FROM store_analytics',
      'SELECT payload FROM inbox_messages',
      'SELECT payload FROM purchase_design_payloads',
      'SELECT payload FROM purchase_offer_payloads',
      'SELECT draft_value FROM product_configs',
      'SELECT original_key FROM artwork_assets',
      'SELECT order_id FROM purchase_orders',
      'SELECT overlays FROM merchant_preferences',
      'SELECT * FROM shops',
      "UPDATE shops SET shop_domain='x'",
      'UPDATE merchant_preferences SET usage_statistics=false',
      'DELETE FROM operator_changes',
      "UPDATE operator_changes SET operator='someone@example.com'",
      "INSERT INTO operator_changes(changed_at, operator, action) VALUES(now()-interval '1 year', 'a@b', 'test_store')",
      "UPDATE store_plans SET plan='pro'",
      'UPDATE purchase_discovery_skips SET resolved_at=now()',
      'DELETE FROM purchase_discovery_skips',
      'DELETE FROM shops',
      'CREATE TABLE mine(id int)',
    ])
      await expect(pool.query(statement), statement).rejects.toMatchObject({ code: '42501' });
  });

  it('shows a product under its title, and counts as live what the app counts as published', async () => {
    const live = await product('Hoodie', { mode: 'required', readiness: 'ready' });
    await product('Cap', { mode: 'optional', readiness: 'ready' });
    await product('Mug');
    await markShopifyProductDeleted(db, shop.shopId, await product('Poncho'));
    const { total, newest } = await facts.products(shop.shopId, 3);
    expect([total, newest.length]).toEqual([4, 3]);
    const all = (await facts.products(shop.shopId, 9)).newest.map(({ title, state }) => [title, state]);
    expect(Object.fromEntries(all)).toEqual({ Hoodie: 'live', Cap: 'off', Mug: 'draft', Poncho: 'deleted' });
    expect(await listConfiguredProducts(db, shop.shopId, { state: 'published', after: null, limit: 9 })).toEqual([
      live,
    ]);
    expect((await facts.stores()).find(({ id }) => id === shop.shopId)).toMatchObject({
      liveProducts: 1,
      setUpProducts: 4,
    });
  });

  it('lists what is wrong once, starts a try again, and leaves out what was handled', async () => {
    const { shopId } = shop;
    const [order, edited, cancelled, fine] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const observed = (
      purchase: string,
      exception: string | null,
      changed: Date,
      ended: Date | null = null,
      read = changed,
    ) =>
      [
        `INSERT INTO purchase_observations(observation_id,shop_id,installation_generation,purchase_id,source_updated_at,observed_at,digest,financial_status,exception,cancelled_at)
         VALUES(gen_random_uuid(),$1,1,$2,$3,$7,$4,'PAID',$5,$6)`,
        [shopId, purchase, changed, randomUUID().replaceAll('-', '').repeat(2), exception, ended, read],
      ] as [string, unknown[]];
    const changed = minutesAgo(30);
    await past([
      ...[order, edited, cancelled, fine].map((id, at): [string, unknown[]] => [
        `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor,is_test)
         VALUES($1,$2,1,'gid://shopify/Order/'||$3,$4,'EUR',100,$5)`,
        [id, shopId, String(at + 1), minutesAgo(at * 60 * 20 + 60), at === 3],
      ]),
      ["INSERT INTO purchase_order_labels(shop_id,purchase_id,order_name) VALUES($1,$2,'#1001')", [shopId, order]],
      observed(order, 'ORDER_LINE_MISMATCH', changed),
      observed(edited, 'UNSUPPORTED_ORDER_EDIT', minutesAgo(90)),
      observed(edited, 'ORDER_EDITED', minutesAgo(40)),
      observed(cancelled, 'ORDER_LINE_MISMATCH', changed, new Date()),
      observed(fine, 'PAYMENT_TIME_UNAVAILABLE', changed),
      [
        `INSERT INTO purchase_discovery_skips(shop_id,installation_generation,order_id,order_updated_at,failure_kind,skipped_at,last_attempt_at)
         VALUES($1,1,'gid://shopify/Order/77',now(),'incomplete_order',now()-interval '8 days',now()-interval '1 day')`,
        [shopId],
      ],
      [
        `INSERT INTO shop_credentials(shop_id,installation_generation,state,access_expires_at,refresh_expires_at,wrapping_key_id,access_envelope,refresh_envelope)
         VALUES($1,1,'active',now(),now(),'k','{}','{}')`,
        [shopId],
      ],
      [
        `INSERT INTO purchase_reconciliation_cursors(shop_id,installation_generation,window_since,window_until,next_attempt_at,last_error_class)
         VALUES($1,1,now()-interval '3 hours',now()-interval '20 minutes',now()+interval '3 minutes','PURCHASE_DISCOVERY_UNAVAILABLE')`,
        [shopId],
      ],
      [
        `INSERT INTO artwork_assets(asset_id,shop_id,installation_generation,owner_hash,declared_mime,declared_bytes,state,quarantine_key,original_key,preview_key,collected_at,upload_until,expires_at,manifest,quarantine_cleanup_attempts,quarantine_cleanup_failure,quarantine_cleanup_review_at)
         VALUES(gen_random_uuid(),$1,1,repeat('a',64),'image/png',1,'USABLE','q','o','p',now()-interval '1 day',now()-interval '1 day'+interval '1 minute',now()+interval '1 day','{}',12,'STORAGE_UNAVAILABLE',now()-interval '1 hour')`,
        [shopId],
      ],
    ]);
    const list = async () => (await facts.problems()).sort((a, b) => a.kind.localeCompare(b.kind));
    const store = { id: shopId, domain: shop.shopDomain };
    const found = await list();
    expect(found).toMatchObject([
      { id: `files:${shopId}`, kind: 'file-cleanup', subject: '1 file', code: 'STORAGE_UNAVAILABLE', store },
      {
        id: `order:${order}:ORDER_LINE_MISMATCH:${changed.getTime()}`,
        kind: 'order-unmatched',
        subject: '#1001',
        needsUs: true,
        store,
      },
      { id: `skip:${shopId}:gid://shopify/Order/77`, kind: 'order-unread', subject: 'Shopify ID 77', needsUs: true },
      { id: `shopify:${shopId}`, kind: 'shopify-unreachable', needsUs: false, store },
    ]);
    const [files, wrong, unread, away] = found;
    if (!files || !wrong || !unread || !away) throw new Error('Expected problems');
    const { orders, ticked } = (await facts.stores())[0]!;
    expect(orders).toMatchObject({ lastDay: 2, dayBefore: 0, last30Days: 2, total: 2 });
    expect(orders.days).toEqual([...Array(29).fill(0), 2]);
    expect(ticked).toEqual(['test']);
    // Shopify can take a cancellation back: the newest reading of the order decides.
    const sold = async () => (await facts.stores())[0]?.orders.total;
    await past([observed(cancelled, null, minutesAgo(20))]);
    expect(await sold()).toBe(3);
    await past([observed(cancelled, null, minutesAgo(10), minutesAgo(10))]);
    expect(await sold()).toBe(2);
    // A test store's test order counts too, its cancelled one doesn't.
    for (const [test, total] of [
      [true, 3],
      [false, 2],
    ] as const) {
      await createTenantRepository(db).keepDevelopmentStore(shopId, '1', test);
      expect(await sold()).toBe(total);
    }
    const state = async (code: string) => {
      await owner.query('UPDATE purchase_reconciliation_cursors SET last_error_class=$1', [code]);
      return (await facts.problems()).find(({ id }) => id === `shopify:${shopId}`);
    };
    await owner.query("UPDATE purchase_reconciliation_cursors SET window_until=window_until-interval '2 hours'");
    for (const [code, kind, needsUs] of [
      ['STORE_FROZEN', 'store-frozen', false],
      ['STORE_LOCKED', 'store-locked', false],
      ['STORE_BLOCKED', 'store-blocked', true],
      ['STORE_CLOSED', 'store-closed', false],
    ] as const)
      expect(await state(code), code).toMatchObject({ kind, code, needsUs });
    expect(await state('PURCHASE_DISCOVERY_UNAVAILABLE')).toMatchObject({ kind: 'shopify-unreachable', needsUs: true });
    await owner.query("UPDATE purchase_reconciliation_cursors SET window_until=window_until+interval '2 hours'");
    expect(await state('STORE_BLOCKED'), 'not in the first hour').toMatchObject({ needsUs: false });
    await state('PURCHASE_DISCOVERY_UNAVAILABLE');

    const seen = Date.parse((await facts.background()).workerSeenAt ?? '');
    expect(Math.abs(seen - minutesAgo(2).getTime())).toBeLessThan(10_000);

    const twice = async (change: () => Promise<unknown>) => expectOne(await Promise.all([change(), change()]));
    await twice(() => facts.retry(by, unread));
    await twice(() => facts.retry({ ...by, reason: null }, files));
    await twice(() => facts.markHandled({ ...by, reason: null }, wrong));
    expect(await facts.markHandled(by, away), 'only an order can be marked').toBe('unchanged');
    expect(await list()).toMatchObject([{ kind: 'order-unread', needsUs: false }, { kind: 'shopify-unreachable' }]);
    // Reading the same order again keeps it handled; a later change of the order brings it back.
    await past([observed(order, 'ORDER_LINE_MISMATCH', changed, null, minutesAgo(1))]);
    expect((await list()).map(({ kind }) => kind)).toEqual(['order-unread', 'shopify-unreachable']);
    await past([observed(order, 'ORDER_LINE_MISMATCH', minutesAgo(1))]);
    expect((await list()).map(({ kind }) => kind)).toEqual(['order-unmatched', 'order-unread', 'shopify-unreachable']);
    expect(await facts.changes({ atMost: 1 })).toMatchObject([
      { action: 'order_problem_handled', about: wrong.id, order: '#1001', reason: null, store },
    ]);
  });

  it('remembers that we wrote to a store, only for this time and until that is taken back', async () => {
    const asker = { operator: by.operator, reason: null };
    const { shopId } = shop;
    const find = async (kind: string) => {
      const found = (await facts.problems()).find((problem) => problem.kind === kind);
      if (!found) throw new Error(`Expected ${kind}`);
      return found;
    };
    const lost = await (async () => {
      await past([["UPDATE shop_credentials SET state='reauth-required'", []]]);
      return find('connection-lost');
    })();
    expect(lost.asked).toBeNull();
    const both = await Promise.all([facts.markAsked(asker, lost, 'sent'), facts.markAsked(asker, lost, 'sent')]);
    expectOne(both);
    const told = await find('connection-lost');
    expect(told.asked).toEqual({ at: expect.any(String), by: by.operator });
    expect(await facts.markAsked(asker, told, 'sent')).toBe('unchanged');
    expect(await facts.markAsked(asker, lost, 'again'), 'nobody saw that it was sent').toBe('unchanged');
    expect(await facts.changes({ shopId, atMost: 1 })).toMatchObject([
      { action: 'store_asked', about: lost.id, to: { to: 'sent' }, order: null, reason: null },
    ]);
    const back = await facts.markAsked(asker, told, 'again');
    if (typeof back === 'string') throw new Error(back);
    expect(await facts.changes({ ids: [back.id], atMost: 1 })).toMatchObject([{ id: back.id, to: { to: 'again' } }]);
    expect((await find('connection-lost')).asked).toBeNull();
    expect(await facts.markAsked(asker, told, 'again')).toBe('changed-meanwhile');
    expect(await facts.markAsked(asker, lost, 'sent')).toEqual({ id: expect.any(String) });
    // The same ID, but the connection was lost once more.
    await past([["UPDATE shop_credentials SET updated_at=updated_at+interval '1 day'", []]]);
    const later = await find('connection-lost');
    expect([later.id, later.asked]).toEqual([lost.id, null]);
    expect(await facts.markAsked(asker, lost, 'sent')).toBe('changed-meanwhile');
    await past([["UPDATE shop_credentials SET state='active'", []]]);

    // Another problem with the same ID and start asks for something else.
    const reading = async (code: string, minutes = 0) =>
      past([
        [
          `UPDATE purchase_reconciliation_cursors SET last_error_class=$1,
             window_until=window_until-$2*interval '1 minute', next_attempt_at=next_attempt_at+interval '5 minutes'`,
          [code, minutes],
        ],
      ]);
    await reading('STORE_BLOCKED', 120);
    expect(await facts.markAsked(asker, await find('store-blocked'), 'sent')).toEqual({ id: expect.any(String) });
    await reading('STORE_BLOCKED');
    expect((await find('store-blocked')).asked, 'a next failed try').not.toBeNull();
    await reading('PURCHASE_DISCOVERY_UNAVAILABLE');
    const away = await find('shopify-unreachable');
    expect(away.asked).toBeNull();
    expect(await facts.markAsked(asker, away, 'sent'), 'nothing to ask a store').toBe('unchanged');
    expect(await facts.markAsked(asker, { ...away, kind: 'store-blocked' }, 'sent'), 'not what it is').toBe(
      'changed-meanwhile',
    );
    await reading('PURCHASE_DISCOVERY_UNAVAILABLE', -120);

    // Reading the same version of an order again is the same problem.
    const wrong = await find('order-unmatched');
    expect(await facts.markAsked(asker, wrong, 'sent')).toEqual({ id: expect.any(String) });
    const again = `INSERT INTO purchase_observations(observation_id,shop_id,installation_generation,purchase_id,source_updated_at,observed_at,digest,financial_status,exception)
      SELECT gen_random_uuid(),shop_id,installation_generation,purchase_id,source_updated_at+$2*interval '1 minute',now(),$1,'PAID',exception
      FROM purchase_observations WHERE exception='ORDER_LINE_MISMATCH' AND purchase_id=$3 ORDER BY source_updated_at DESC, observed_at DESC LIMIT 1`;
    const orderId = wrong.id.split(':')[1];
    await past([[again, ['a'.repeat(64), 0, orderId]]]);
    const same = await find('order-unmatched');
    expect([same.id, same.since, same.asked?.by]).toEqual([wrong.id, wrong.since, by.operator]);
    expect(await facts.changes({ shopId, atMost: 1 })).toMatchObject([{ order: '#1001' }]);
    await past([[again, ['b'.repeat(64), 0.5, orderId]]]);
    expect((await find('order-unmatched')).asked, 'the order was changed').toBeNull();
  });

  it('turns statistics off, and logs it with who and why', async () => {
    const { shopId } = shop;
    await owner.query("INSERT INTO store_analytics(shop_id,secret) VALUES($1,decode(repeat('00',32),'hex'))", [shopId]);
    await owner.query("INSERT INTO designer_days(shop_id,day,counts) VALUES($1,current_date,'{}')", [shopId]);
    const left = async () =>
      (
        await owner.query(
          `SELECT (SELECT count(*)::int FROM store_analytics) AS ids, (SELECT count(*)::int FROM designer_days) AS days,
             (SELECT count(*)::int FROM analytics_deletions) AS deletions,
             (SELECT usage_statistics FROM merchant_preferences) AS "on"`,
        )
      ).rows[0];
    const off = (from: boolean, erase: boolean) => facts.turnStatisticsOff(by, shopId, { from, erase });
    // The app may be at work on the store, such as an email about artwork.
    const work = await owner.connect();
    await work.query('BEGIN');
    await work.query('SELECT 1 FROM shops WHERE shop_id=$1 FOR SHARE', [shopId]);
    const both = await Promise.all([off(true, false), off(true, false)]).finally(async () => {
      await work.query('ROLLBACK');
      work.release();
    });
    expectOne(both);
    expect(await left()).toEqual({ ids: 1, days: 0, deletions: 0, on: false });
    const { rows: known } = await owner.query('SELECT analytics_id AS id FROM store_analytics');
    expect((await facts.stores())[0]).toMatchObject({ statistics: false, analyticsId: known[0].id });
    expect(await off(false, true)).toEqual({ id: expect.any(String) });
    expect(await left()).toEqual({ ids: 0, days: 0, deletions: 1, on: false });
    expect(await off(false, true)).toBe('unchanged');
    expect(await facts.changes({ shopId, atMost: 2 })).toMatchObject([
      { action: 'statistics_off', to: { erase: true }, by: by.operator, reason: by.reason },
      { action: 'statistics_off', to: { erase: false } },
    ]);
    expect(await facts.turnStatisticsOff(by, randomUUID(), { from: true, erase: true })).toBe('gone');
  });

  it('shows what Shopify asked to delete, and forgets an erased store with its history', async () => {
    const gone = await createErasableShop(db);
    await board.setTestStore(by, gone.shopId, { from: false, to: true });
    await uninstallShop(db, gone);
    expect((await facts.stores()).find(({ id }) => id === gone.shopId)?.uninstalledAt).not.toBeNull();
    await eraseShop(db, gone);
    expect((await facts.stores()).map(({ id }) => id)).toEqual([shop.shopId]);
    expect(await facts.changes({ shopId: gone.shopId, atMost: 9 })).toEqual([]);
    expect(await facts.requests()).toMatchObject([
      { kind: 'store', state: 'running', finishedAt: null, orders: null, test: true },
    ]);
    await past([
      ["UPDATE customer_privacy_receipts SET operation='SHOP_ERASURE_BLOCKED' WHERE shop_id=$1", [gone.shopId]],
      ['DELETE FROM uninstall_privacy_scopes WHERE shop_id=$1', [gone.shopId]],
    ]);
    const { rows } = await owner.query("SELECT uninstall_privacy_status()->>'unrecoveredBlockedReceiptCount' AS held");
    expect(rows).toEqual([{ held: '1' }]);
    expect(await facts.requests()).toMatchObject([{ kind: 'store', state: 'held' }]);
    const held = async () => {
      const found = (await facts.problems()).find(({ kind }) => kind === 'erasure-held');
      if (!found) throw new Error('Expected a held erasure');
      return found;
    };
    expect(await held()).toMatchObject({ test: true, asked: null });
    // It is passed on without the store, which is erased. An earlier report holds until 7 of the 30 days are left.
    const begun = (days: string) =>
      past([
        [
          'UPDATE customer_privacy_receipts SET staged_at=now()-$2::interval WHERE shop_id=$1',
          [gone.shopId, `${days} days`],
        ],
      ]);
    const passOn = async (to: 'sent' | 'again') => facts.markAsked({ ...by, reason: null }, await held(), to);
    const toldDaysAgo = async (days: string) => {
      const { id, since } = await held();
      await past([
        [
          `UPDATE operator_changes SET changed_at=now()-$2::interval,
             new_value=jsonb_set(new_value, '{since}', to_jsonb($3::text)) WHERE subject=$1`,
          [id, `${days} days`, since],
        ],
      ]);
      return (await held()).asked;
    };
    await begun('22.9');
    expect(await passOn('sent')).toEqual({ id: expect.any(String) });
    expect((await held()).asked?.by).toBe(by.operator);
    expect(await facts.changes({ atMost: 1 })).toMatchObject([
      { action: 'store_asked', about: (await held()).id, store: null },
    ]);
    expect(await toldDaysAgo('5')).not.toBeNull();
    await begun('23.1');
    expect(await toldDaysAgo('5'), 'in the last week').toBeNull();
    expect(await passOn('sent')).toEqual({ id: expect.any(String) });
    expect((await held()).asked).not.toBeNull();
    // From then on it holds for 7 days, also after the 30.
    await begun('31');
    expect(await toldDaysAgo('6.9')).not.toBeNull();
    expect(await toldDaysAgo('7.1')).toBeNull();
    expect(await passOn('sent')).toEqual({ id: expect.any(String) });
    expect(await passOn('again')).toEqual({ id: expect.any(String) });
    expect((await held()).asked).toBeNull();
    // The store is gone, but it was a test store.
    const about = async (test: boolean) => (await facts.changes({ test, atMost: 99 })).map(({ about }) => about);
    expect(await about(true)).toContain((await held()).id);
    expect(await about(false)).not.toContain((await held()).id);
  });

  it('gives a failed privacy message the same deadline, and no other message', async () => {
    const receive = async (topic: string, days: number) => {
      const id = randomUUID();
      await past([
        [
          `INSERT INTO inbox_messages(id,source,shop_id,installation_generation,payload,payload_sha256,received_at,state,
             retention_class,purge_after,erasure_state)
           VALUES($1,'shopify',$2,1,''::bytea,encode(sha256(''::bytea),'hex'),$3,'failed','shopify',now()+interval '1 day','retained')`,
          [id, shop.shopId, minutesAgo(days * 24 * 60)],
        ],
        [
          `INSERT INTO shopify_webhook_deliveries(inbox_id,shop_domain,delivery_id,topic,api_version,triggered_at)
           VALUES($1,'message.myshopify.com',$2,$3,'2026-10',now())`,
          [id, id, topic],
        ],
      ]);
      return id;
    };
    const find = async (id: string) => {
      const found = (await facts.problems()).find((problem) => problem.id === `message:${id}`);
      if (!found) throw new Error('Expected a failed message');
      return found;
    };
    const passOn = async (id: string) => facts.markAsked({ ...by, reason: null }, await find(id), 'sent');
    const early = (id: string) =>
      past([["UPDATE operator_changes SET changed_at=now()-interval '5 days' WHERE subject=$1", [`message:${id}`]]]);
    for (const topic of ['shop/redact', 'customers/redact', 'customers/data_request']) {
      const id = await receive(topic, 24);
      const { since, dueAt } = await find(id);
      expect(Date.parse(dueAt ?? '') - Date.parse(since), topic).toBe(30 * 24 * 60 * 60_000);
      expect((await facts.requests()).find((request) => request.id === id)).toMatchObject({ state: 'held' });
      expect(await passOn(id)).toEqual({ id: expect.any(String) });
      expect((await find(id)).asked).not.toBeNull();
      await early(id);
      expect((await find(id)).asked, topic).toBeNull();
    }
    const other = await receive('app/uninstalled', 24);
    expect((await find(other)).dueAt).toBeNull();
    expect(await passOn(other)).toEqual({ id: expect.any(String) });
    await early(other);
    expect((await find(other)).asked).not.toBeNull();
  });

  it('remembers who passed on the report of an error that has no store', async () => {
    const asker = { operator: by.operator, reason: null };
    const error = {
      id: randomUUID(),
      since: '2026-12-01T00:00:00.000Z',
      title: 'Crash in the Designer',
      told: null,
      test: false,
    };
    const told = async () => (await facts.passedOn({ test: false })).find(({ id }) => id === error.id) ?? null;
    const both = await Promise.all([facts.passOnError(asker, error, 'sent'), facts.passOnError(asker, error, 'sent')]);
    expectOne(both);
    const first = await told();
    expect(first).toEqual({ id: error.id, at: expect.any(String), by: by.operator });
    expect(await facts.changes({ test: false, atMost: 1 })).toMatchObject([
      { action: 'store_asked', about: error.id, to: { to: 'sent', title: error.title }, store: null, reason: null },
    ]);
    // The same error in Test is passed on there.
    expect(await facts.passedOn({ test: true })).toEqual([]);
    expect(await facts.passOnError(asker, { ...error, test: true }, 'sent')).toEqual({ id: expect.any(String) });
    expect(await told()).toEqual(first);
    const lines = async (test: boolean) =>
      (await facts.changes({ test, atMost: 99 })).filter(({ about }) => about === error.id).length;
    expect([await lines(false), await lines(true)]).toEqual([1, 1]);
    // Once more, when it is still seen a week later.
    expect(await facts.passOnError(asker, { ...error, told: first }, 'sent')).toEqual({ id: expect.any(String) });
    expect(await facts.passOnError(asker, { ...error, told: first }, 'again')).toBe('changed-meanwhile');
    expect(await facts.passOnError(asker, { ...error, told: await told() }, 'again')).toEqual({
      id: expect.any(String),
    });
    expect(await told()).toBeNull();
    expect(await facts.passOnError(asker, error, 'again')).toBe('unchanged');
  });

  it('tells who says that a store is a test store', async () => {
    const ours = await createErasableShop(db);
    const read = async () => {
      const found = (await facts.stores()).find(({ id }) => id === ours.shopId);
      return [found?.test, found?.markedTest, found?.developmentStore];
    };
    expect(await read()).toEqual([false, false, false]);
    await createTenantRepository(db).keepDevelopmentStore(ours.shopId, '1', true);
    expect(await read()).toEqual([true, false, true]);
    await board.setTestStore(by, ours.shopId, { from: false, to: true });
    await createTenantRepository(db).keepDevelopmentStore(ours.shopId, '1', false);
    expect(await read()).toEqual([true, true, false]);
    // The limit counts only what is asked for.
    const latest = async (test: boolean) => (await facts.changes({ test, atMost: 1 })).map(({ store }) => store?.id);
    expect(await latest(true)).toEqual([ours.shopId]);
    expect(await latest(false)).not.toEqual([ours.shopId]);
    await board.setAudience(by, 'm5.copy-setup', { from: 'plan', to: 'everyone' });
    expect(await latest(true)).toEqual([ours.shopId]);
    expect(await facts.changes({ test: false, atMost: 1 })).toMatchObject([{ action: 'feature_setting', store: null }]);
    await board.setAudience(by, 'm5.copy-setup', { from: 'everyone', to: 'plan' });
    await uninstallShop(db, ours);
  });

  it('takes stores that left before migration 116 for test stores, and never forgets that of an erased one', async () => {
    const [gone, left, here] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    for (const one of [gone, left]) await uninstallShop(db, one);
    await eraseShop(db, gone);
    const source = migrations.find(({ version }) => version === '20261231000400')?.source ?? '';
    const [up = '', down = ''] = source.split('-- migrate:down');
    const client = await owner.connect();
    try {
      await client.query('BEGIN; UPDATE installation_generations SET development_store=NULL');
      await client.query(down);
      await client.query(up);
      const { rows } = await client.query(
        'SELECT shop_id, development_store FROM installation_generations WHERE shop_id=ANY($1) ORDER BY array_position($1, shop_id)',
        [[gone.shopId, left.shopId, here.shopId]],
      );
      expect(rows).toEqual([
        { shop_id: gone.shopId, development_store: true },
        { shop_id: left.shopId, development_store: true },
        { shop_id: here.shopId, development_store: null },
      ]);
      await expect(client.query(down)).rejects.toThrow('which erased stores were test stores');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await uninstallShop(db, here);
  });

  it('counts what was installed and removed, also of stores that came back or are erased', async () => {
    const now = new Date('2026-12-29T12:00:00Z');
    const dates = (id: string, generation: number, installed: string, left: string | null): [string, unknown[]] => [
      'UPDATE installation_generations SET activated_at=$3, deactivated_at=$4 WHERE shop_id=$1 AND generation=$2',
      [id, generation, installed, left],
    ];
    const [fresh, older, back, gone, ours, goneOurs] = [
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
      await createErasableShop(db),
    ];
    await createTenantRepository(db).keepDevelopmentStore(ours.shopId, '1', true);
    await board.setTestStore(by, goneOurs.shopId, { from: false, to: true });
    for (const one of [back, gone, goneOurs]) await uninstallShop(db, one);
    await reinstallShop(db, back);
    for (const one of [gone, goneOurs]) await eraseShop(db, one);
    await past([
      // Thirty days until 29 December start on 30 November in Amsterdam, an hour before that day in UTC.
      dates(fresh.shopId, 1, '2026-11-29T23:00:00Z', null),
      dates(older.shopId, 1, '2026-11-29T22:59:59Z', null),
      dates(back.shopId, 1, '2026-06-01T12:00:00Z', '2026-11-30T12:00:00Z'),
      dates(back.shopId, 2, '2026-12-29T11:00:00Z', null),
      dates(gone.shopId, 1, '2026-12-08T12:00:00Z', '2026-12-10T12:00:00Z'),
      dates(ours.shopId, 1, '2026-12-08T12:00:00Z', null),
      dates(goneOurs.shopId, 1, '2026-12-08T12:00:00Z', '2026-12-10T12:00:00Z'),
    ]);
    const mine: string[] = [fresh, older, back, gone, ours, goneOurs].map(({ shopId }) => shopId);
    const installations = (await facts.installations()).filter(({ storeId }) => mine.includes(storeId));
    const merchants = countStores(installations, { now, period: 30, test: false });
    expect(merchants).toMatchObject({
      added: { now: 2, before: 1 },
      removed: { now: 2, before: 0 },
      returned: 1,
      newStores: [
        { id: fresh.shopId, erased: false },
        { id: gone.shopId, erased: true },
      ],
    });
    expect(merchants.bars.map(({ days, installed, removed }) => [days[0], installed, removed])).toEqual([
      ['2026-11-30', 1, 1],
      ['2026-12-07', 1, 1],
      ['2026-12-14', 0, 0],
      ['2026-12-21', 0, 0],
      ['2026-12-28', 1, 0],
    ]);
    expect(countStores(installations, { now, period: 7, test: false })).toMatchObject({
      added: { now: 0, before: 0 },
      removed: { now: 0, before: 0 },
      returned: 1,
    });
    expect(countStores(installations, { now, period: 30, test: true })).toMatchObject({
      added: { now: 2, before: 0 },
      removed: { now: 1, before: 0 },
    });
    const started = (await facts.stores()).filter(({ id }) => id === shop.shopId || id === fresh.shopId);
    expect(countStarted(started)).toEqual({ installed: 2, setup: 1, live: 1, order: 1, gaveUp: 0 });
    // Who removed Insignia after an order is followed, who did before it isn't.
    const removed = started.map((store) => ({ ...store, uninstalledAt: '2026-12-20T12:00:00Z' }));
    expect(countStarted(removed)).toEqual({ installed: 1, setup: 1, live: 1, order: 1, gaveUp: 1 });
    const again = installations.filter(({ storeId, first }) => storeId === back.shopId && !first);
    const twice = countStores([...installations, ...again], { now, period: 30, test: false });
    expect([twice.returned, twice.bars.at(-1)?.installed]).toEqual([1, 2]);
    for (const { shopId } of [fresh, older, ours]) await past([dates(shopId, 1, '2026-01-01', '2026-01-02')]);
    await past([dates(back.shopId, 2, '2026-01-01', '2026-01-02')]);
  });

  it('says nothing about the worker when it has no store to read', async () => {
    const [{ state } = { state: '' }] = (await owner.query('SELECT state FROM shop_credentials')).rows;
    expect([state, (await facts.background()).workerSeenAt]).toEqual(['active', expect.any(String)]);
    await past([["UPDATE shop_credentials SET state='reauth-required'", []]]);
    expect(await facts.background()).toMatchObject({ installed: 1, workerSeenAt: null });
    await uninstallShop(db, shop);
    expect(await facts.background()).toMatchObject({ installed: 0, workerSeenAt: null });
  });
});
