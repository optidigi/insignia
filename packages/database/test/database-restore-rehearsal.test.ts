import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolConfig } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ExclusionEnvelope } from '../../../scripts/privacy/restore-exclusions.mts';
import { reportPoolClientErrors } from '../src/client/pool-errors.js';
import { databaseRestoreFixture, type RestoreState } from './support/database-restore-fixture.js';
import { migrate, migrations } from './support/migrated-database.js';

/** The database restore runbook (deployment/m5-runtime/database-restore) on synthetic data. The steps run in
 * order on one pair of databases. */
const tools = process.env.INSIGNIA_PG_BIN;
const required = process.env.INSIGNIA_REQUIRE_PG_TOOLS_TEST === '1';
const rehearse = it.runIf(Boolean(tools) || required);
// Longer than the carry's 5 s lock wait, so that its own error shows.
vi.setConfig({ testTimeout: 30_000 });
const runbook = fileURLToPath(new URL('../../../deployment/m5-runtime/database-restore/', import.meta.url));
const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const saved = `restore_present_${suffix}`;
const copy = `insignia_recovery_${suffix}`;
/** Left as the copy has them. A new table must be put here or in carry-forward.sql. */
const notCarried = [
  // A buyer starts again.
  ...['buyer_admission', 'buyer_commands', 'buyer_sessions', 'buyer_visitor_admission', 'cart_applications'],
  ...['design_drafts', 'quote_proposals'],
  // Renewed by the erasure import: old customer links and e-mails must not work again.
  ...['customer_artwork_epoch', 'customer_artwork_grants', 'customer_artwork_notifications'],
  'customer_artwork_submissions',
  // Repeated by the import of the erasures.
  ...['customer_asset_erasure_fences', 'customer_order_erasure_fences', 'customer_privacy_order_links'],
  ...['customer_privacy_receipts', 'customer_quote_erasure_fences', 'shop_privacy_fences', 'shop_privacy_finalization'],
  ...['shop_privacy_proof_key', 'shop_privacy_replays', 'shop_privacy_successor_decisions'],
  ...['uninstall_privacy_recoveries', 'uninstall_privacy_scopes'],
  // Finished work; the worker reads orders again from its older position.
  ...['idempotency_records', 'outbox_events', 'purchase_discovery_skips', 'purchase_reconciliation_cursors'],
  // A reinstalled shop's product scan goes on from the older place, or starts over.
  'leftover_product_fields',
];

const address = (database: string) => {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.href;
};
const connect = (config: PoolConfig) => reportPoolClientErrors(new Pool(config), () => undefined);
const run = (program: string, args: string[], input?: string) =>
  execFileSync(join(tools!, program), args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
/** As the runbook runs them: a program with only the address of one database. */
const operation = (database: string, script: string, ...args: string[]) =>
  JSON.parse(
    execFileSync(process.execPath, [fileURLToPath(new URL(`../../../scripts/${script}`, import.meta.url)), ...args], {
      env: { PATH: process.env.PATH, DATABASE_URL: address(database) },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
const file = (database: string, name: string, change = (text: string) => text, skip = 'none', from = saved) =>
  run(
    'psql',
    ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-v', `saved=${from}`, '-v', `skip=${skip}`, '-d', address(database)],
    change(readFileSync(join(runbook, name), 'utf8')),
  )
    .trim()
    .split('\n');
const lines = (all: string[], prefix: string) => all.filter((line) => line.startsWith(prefix));
async function on<T>(database: string, use: (pool: Pool) => Promise<T>) {
  const pool = connect({ connectionString: address(database), max: 1 });
  try {
    return await use(pool);
  } finally {
    await pool.end();
  }
}
const value = (database: string, query: string, parameters: unknown[] = []) =>
  on(database, async (pool) => Object.values((await pool.query(query, parameters)).rows[0] ?? {})[0]);

let admin: Pool;
let state: RestoreState;
let changes: Awaited<ReturnType<ReturnType<typeof databaseRestoreFixture>['after']>>;
let directory: string;

beforeAll(async () => {
  if (!tools) {
    if (required) throw new Error('INSIGNIA_PG_BIN must name the PostgreSQL 18 programs');
    return;
  }
  directory = await mkdtemp(join(tmpdir(), 'database-restore-'));
  admin = connect({ connectionString: new URL(process.env.DATABASE_URL!).href, max: 1 });
  await admin.query(`CREATE DATABASE ${saved}`);
  const pool = connect({ connectionString: address(saved), max: 4 });
  try {
    await migrate(pool, address(saved));
    const fixture = databaseRestoreFixture(pool);
    state = await fixture.before();
    run('pg_dump', ['-d', address(saved), '-Fc', '-f', join(directory, 'copy.dump')]);
    changes = await fixture.after(state);
  } finally {
    await pool.end();
  }
}, 120_000);
afterAll(async () => {
  if (!admin) return;
  for (const database of [copy, saved]) await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
});

rehearse('step 4: the restored copy has the same schema, owners and grants', async () => {
  await admin.query(`CREATE DATABASE ${copy} TEMPLATE template0`);
  run('pg_restore', ['-d', address(copy), '--exit-on-error', join(directory, 'copy.dump')]);
  expect(file(copy, 'checks.sql')).toEqual(file(saved, 'checks.sql'));
});

rehearse('step 5: the dry run reports every table and changes nothing', async () => {
  const before = file(copy, 'ready.sql');
  const dryRun = (skip: string) =>
    file(copy, 'carry-forward.sql', (text) => text.replace(/^COMMIT;$/m, 'ROLLBACK;'), skip);
  expect(dryRun('none')[0]).toBe('table|group|in copy|in saved|only in saved|only in copy|after');
  expect(dryRun('none')).toContain('purchase_orders|orders|4|4|2|2|3');
  expect(dryRun('config,orders')).toContain('purchase_orders|not carried|4|4|2|2|2');
  expect(file(copy, 'ready.sql')).toEqual(before);
  const sql = readFileSync(join(runbook, 'carry-forward.sql'), 'utf8');
  const tables = await value(
    saved,
    "SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_tables WHERE schemaname='public' AND tablename<>'schema_migrations'",
  );
  expect((tables as string[]).filter((table) => !sql.includes(`', '${table}', '`))).toEqual(notCarried.sort());
});

rehearse('step 5: carries tokens, keys, publications, quotes and files, and leaves no foreign access', async () => {
  const report = file(copy, 'carry-forward.sql');
  expect(report.at(-1)).toBe('carry forward finished; extensions: plpgsql');
  const { sale } = state;
  const same = (query: string, parameters: unknown[]) =>
    Promise.all([copy, saved].map((database) => value(database, query, parameters)));
  for (const query of [
    'SELECT access_envelope FROM shop_credentials WHERE shop_id=$1',
    'SELECT authorization_epoch FROM installation_generations WHERE shop_id=$1',
    'SELECT array_agg(key_id||state ORDER BY key_id) FROM signing_keys WHERE shop_id=$1',
    'SELECT revision_id FROM m5_current_publication_pointer WHERE shop_id=$1',
    'SELECT count(*) FROM accepted_quotes WHERE shop_id=$1',
    'SELECT jsonb_agg(to_jsonb(p) ORDER BY purchase_id) FROM purchase_design_payloads p WHERE shop_id=$1',
    'SELECT jsonb_agg(to_jsonb(a) ORDER BY asset_id) FROM artwork_assets a WHERE shop_id=$1',
    'SELECT jsonb_agg(to_jsonb(e)) FROM purchase_artwork_events e WHERE shop_id=$1',
  ]) {
    const [restored, present] = await same(query, [sale.shopId]);
    expect(restored, query).toEqual(present);
  }
  for (const shopId of [changes.added, changes.addedAndErased.shopId])
    expect(await value(copy, 'SELECT count(*) FROM shops WHERE shop_id=$1', [shopId])).toBe('1');
  expect(await value(copy, 'SELECT count(*) FROM method_catalog WHERE shop_id=$1', [state.erasedLater.shopId])).toBe(
    '1',
  );
});

rehearse('steps 6 and 7: repeats every erasure and expiry since the copy', async () => {
  const exclusions = join(directory, 'exclusions.json');
  const exported = operation(saved, 'privacy/restore-exclusions.mts', 'export', exclusions);
  const envelope: ExclusionEnvelope = JSON.parse(readFileSync(exclusions, 'utf8'));
  expect(exported.exportedReceipts).toBe(envelope.data.receipts.length);
  const imported = operation(copy, 'privacy/restore-exclusions.mts', 'import', exclusions);
  expect(imported.receipts).toBe(exported.exportedReceipts);
  const wasTest = 'SELECT development_store FROM installation_generations WHERE shop_id=$1';
  expect(await value(copy, wasTest, [state.erasedLater.shopId])).toBe(true);
  expect(await value(copy, wasTest, [changes.addedAndErased.shopId])).toBeNull();
  expect(
    await value(copy, 'SELECT count(*) FROM method_catalog WHERE shop_id=ANY($1::text[])', [
      [state.erasedLater.shopId, changes.addedAndErased.shopId, state.erasedBefore.shopId],
    ]),
  ).toBe('0');
  for (const [shop, finished] of [
    ['underWay', '1'],
    ['underWayAndBack', '1'],
    ['goneClosed', '1'],
    ['goneOpen', '0'],
    ['leftClosed', '1'],
    ['leftOpen', '0'],
  ] as const) {
    const drained = 'SELECT count(*) FROM shop_privacy_finalization WHERE shop_id=$1 AND drained_at IS NOT NULL';
    expect(await value(saved, drained, [state[shop].shopId]), shop).toBe(finished);
    expect(await value(copy, drained, [state[shop].shopId]), shop).toBe('1');
  }
  expect(
    await value(copy, "SELECT count(*) FROM inbox_messages WHERE id=ANY($1::uuid[]) AND payload=''::bytea", [
      state.generics,
    ]),
  ).toBe('7');
  for (const table of ['method_catalog', 'signing_keys', 'shop_credentials', 'uninstall_destinations']) {
    const count = `SELECT count(*) FROM ${table} WHERE shop_id=$1 AND ${table === 'method_catalog' ? 'true' : 'installation_generation=1'}`;
    const [restored, present] = [
      Number(await value(copy, count, [state.successor.shopId])),
      Number(await value(saved, count, [state.successor.shopId])),
    ];
    expect(restored, table).toBeLessThanOrEqual(present);
  }
  expect(
    await value(copy, 'SELECT count(*) FROM customer_order_erasure_fences WHERE shop_id=$1', [state.customer.shopId]),
  ).toBe('1');
  const { expiringWebhooks } = state;
  await value(
    copy,
    "INSERT INTO pgboss.job(name,id,data) VALUES('insignia.shopify-webhook.v1',$1::uuid,jsonb_build_object('inboxId',$1::text))",
    [expiringWebhooks[0]],
  );
  const kept = () =>
    value(
      copy,
      `SELECT jsonb_build_object(
         'orders',(SELECT jsonb_agg(to_jsonb(p) ORDER BY purchase_id) FROM purchase_orders p),
         'bindings',(SELECT jsonb_agg(to_jsonb(p) ORDER BY purchase_id) FROM purchase_bindings p),
         'paid',(SELECT jsonb_agg(to_jsonb(p) ORDER BY purchase_id) FROM purchase_paid_facts p),
         'artwork dates',(SELECT jsonb_agg(jsonb_build_array(asset_id,collected_at,expires_at,upload_until) ORDER BY asset_id) FROM artwork_assets))`,
    );
  const before = await kept();
  const expired = join(directory, 'expiry.json');
  expect(operation(copy, 'operations/backup-expiry.mts', expired).databaseExpiryReplayed).toBe(true);
  expect(await kept()).toEqual(before);
  expect(JSON.parse(readFileSync(expired, 'utf8')).keys).toContain(
    await value(copy, 'SELECT original_key FROM artwork_assets WHERE shop_id=$1', [state.expiring]),
  );
  expect(await value(copy, 'SELECT count(*) FROM pgboss.job WHERE id=$1::uuid', [expiringWebhooks[0]])).toBe('0');
  expect(
    await value(copy, 'SELECT count(*) FROM purchase_offer_payloads WHERE shop_id=$1 AND erased_at IS NULL', [
      state.expiring,
    ]),
  ).toBe('0');
  expect(
    await value(copy, "SELECT count(*) FROM inbox_messages WHERE id=ANY($1::uuid[]) AND erasure_state='erased'", [
      expiringWebhooks,
    ]),
  ).toBe('6');
  const left = (database: string) =>
    value(
      database,
      `SELECT array_agg(concat_ws('|', w.inbox_id, w.captured_fields, t.topic, t.domain_digest) ORDER BY w.inbox_id)
       FROM webhook_obligation_facts w LEFT JOIN shopify_expired_transport t USING (inbox_id) WHERE inbox_id=ANY($1::uuid[])`,
      [expiringWebhooks.filter((_, index) => index !== 2 && index !== 4)],
    );
  expect(await left(copy)).toEqual(await left(saved));
  expect(await left(copy)).toHaveLength(4);
});

rehearse('step 8: the checks pass', () => {
  expect(file(copy, 'checks.sql')).toEqual(file(saved, 'checks.sql'));
  const ready = file(copy, 'ready.sql');
  expect(lines(ready, 'same')).toHaveLength(8);
  expect(lines(ready, 'same')).toEqual(lines(file(saved, 'ready.sql'), 'same'));
  expect(lines(ready, 'zero').filter((line) => !line.endsWith('|0'))).toEqual([]);
});

rehearse('the carry refuses a database that is not a separate copy', () => {
  expect(() => file(saved, 'carry-forward.sql')).toThrow('run on an insignia_recovery_ database');
});

rehearse('a store that turned usage statistics off stays off, also without the config group', async () => {
  const other = `${copy}_usage`;
  try {
    await admin.query(`CREATE DATABASE ${other} TEMPLATE ${saved}`);
    await value(
      saved,
      `INSERT INTO merchant_preferences(shop_id,usage_statistics) VALUES($1,false)
       ON CONFLICT(shop_id) DO UPDATE SET usage_statistics=false`,
      [state.sale.shopId],
    );
    file(other, 'carry-forward.sql', (text) => text, 'config');
    expect(
      await value(other, 'SELECT usage_statistics FROM merchant_preferences WHERE shop_id=$1', [state.sale.shopId]),
    ).toBe(false);
    const down = migrations.find(({ source }) => source.includes('ADD COLUMN usage_statistics'))!;
    await expect(on(other, (pool) => pool.query(down.source.split('-- migrate:down')[1]!))).rejects.toThrow(
      'turned usage statistics off',
    );
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${other} WITH (FORCE)`);
  }
});

rehearse('a day of Designer use that was sent since the copy is not sent again', async () => {
  const other = `${copy}_days`;
  const add = (database: string, day: string) =>
    value(database, `INSERT INTO designer_days VALUES($1,$2,'{"opened":1}')`, [state.sale.shopId, day]);
  try {
    await value(saved, 'INSERT INTO store_analytics(shop_id,secret) VALUES($1,$2) ON CONFLICT DO NOTHING', [
      state.sale.shopId,
      Buffer.alloc(32, 1),
    ]);
    await add(saved, '2026-12-26');
    await admin.query(`CREATE DATABASE ${other} TEMPLATE ${saved}`);
    await value(saved, 'DELETE FROM designer_days');
    await add(saved, '2026-12-27');
    file(other, 'carry-forward.sql');
    expect(await value(other, 'SELECT string_agg(day::text, $1) FROM designer_days', [','])).toBe('2026-12-27');
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${other} WITH (FORCE)`);
  }
});

rehearse('a visitor of the site who withdrew since the copy is still deleted', async () => {
  const other = `${copy}_visitors`;
  try {
    await value(saved, "INSERT INTO site_visitors(question_version,language,marketing) VALUES(1,'en',false)");
    await admin.query(`CREATE DATABASE ${other} TEMPLATE ${saved}`);
    await value(saved, 'UPDATE site_visitors SET withdrawn_at=now()');
    file(other, 'carry-forward.sql');
    expect(await value(other, 'SELECT count(withdrawn_at)::int FROM site_visitors')).toBe(1);
  } finally {
    await value(saved, 'DELETE FROM site_visitors');
    await admin.query(`DROP DATABASE IF EXISTS ${other} WITH (FORCE)`);
  }
});

rehearse('plan changes since the copy come back once, also of a store that was erased since', async () => {
  const other = `${copy}_plans`;
  const { shopId } = state.sale;
  try {
    await value(saved, `INSERT INTO store_plans(shop_id,plan,paid,seen_at) VALUES($1,'pro',true,now())`, [shopId]);
    await admin.query(`CREATE DATABASE ${other} TEMPLATE ${saved}`);
    await value(saved, `UPDATE store_plans SET plan='standard',seen_at=now()`);
    // As an erasure leaves it, with a day of its own.
    await value(
      saved,
      `INSERT INTO plan_changes(changed_at,from_plan,from_paid,to_plan,to_paid,test_store)
       VALUES('2026-12-30','pro',true,'none',false,false)`,
    );
    file(other, 'carry-forward.sql');
    const rows = `SELECT jsonb_agg(c ORDER BY changed_at, change_id) FROM plan_changes c`;
    expect(await value(other, rows)).toEqual(await value(saved, rows));
    expect(await value(other, 'SELECT count(*)::int FROM plan_changes')).toBe(3);
  } finally {
    await value(saved, 'DELETE FROM store_plans');
    await value(saved, 'DELETE FROM plan_changes');
    await admin.query(`DROP DATABASE IF EXISTS ${other} WITH (FORCE)`);
  }
});

rehearse('a feature that was given and taken back since the copy does not come back, and the log goes on', async () => {
  const other = `${copy}_switches`;
  const give = (name: string) =>
    value(saved, `INSERT INTO store_exceptions VALUES($1,$2,true)`, [state.sale.shopId, name]);
  const log = (database: string) =>
    value(
      database,
      `INSERT INTO operator_changes(operator,shop_id,action,reason,group_id)
       SELECT 'owner@example.com',$1,'store_exception','x',(SELECT group_id FROM store_groups) RETURNING change_id`,
      [state.sale.shopId],
    );
  const group = (name: string) =>
    value(
      saved,
      `WITH made AS (INSERT INTO store_groups(name) VALUES($2) RETURNING group_id)
       INSERT INTO store_group_members SELECT group_id,$1 FROM made`,
      [state.sale.shopId, name],
    );
  try {
    await give('m5.logo-later');
    await group('Partners');
    await log(saved);
    await admin.query(`CREATE DATABASE ${other} TEMPLATE ${saved}`);
    await value(saved, 'DELETE FROM store_exceptions');
    await give('m5.copy-setup');
    await value(saved, "INSERT INTO feature_settings(feature,audience,paused) VALUES('m5.copy-setup','everyone',true)");
    await value(saved, 'DELETE FROM store_groups');
    await group('Friends');
    const last = Number(await log(saved));
    file(other, 'carry-forward.sql');
    expect(await value(other, 'SELECT string_agg(name, $1) FROM store_exceptions', [','])).toBe('m5.copy-setup');
    expect(await value(other, 'SELECT feature FROM feature_settings WHERE paused')).toBe('m5.copy-setup');
    expect(
      await value(other, 'SELECT string_agg(name, $1) FROM store_groups JOIN store_group_members USING(group_id)', [
        ',',
      ]),
    ).toBe('Friends');
    // The first line was of the group that is gone.
    expect(
      await value(
        other,
        `SELECT string_agg(coalesce(name, '-'), ',' ORDER BY change_id)
         FROM operator_changes LEFT JOIN store_groups USING(group_id)`,
      ),
    ).toBe('-,Friends');
    expect(Number(await log(other))).toBe(last + 1);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${other} WITH (FORCE)`);
  }
});

rehearse('the carry also works on databases from before migration 109', async () => {
  const [oldSaved, oldCopy] = [`${saved}_108`, `${copy}_108`];
  const downs = [
    'CREATE TABLE public.plan_changes',
    'CREATE TABLE public.site_visitors',
    'CREATE TABLE public.store_groups',
    'CREATE TABLE public.store_exceptions',
    'CREATE TABLE public.designer_days',
    'ADD COLUMN usage_statistics',
    'CREATE TABLE public.store_analytics',
  ].map((made) => migrations.find(({ source }) => source.includes(made))!);
  try {
    await admin.query(`CREATE DATABASE ${oldSaved} TEMPLATE ${saved}`);
    await on(oldSaved, async (pool) => {
      await pool.query(`DELETE FROM analytics_deletions; DELETE FROM store_analytics;
        DELETE FROM store_exceptions; DELETE FROM operator_changes; DELETE FROM feature_settings; DELETE FROM store_groups;
        UPDATE merchant_preferences SET usage_statistics=true`);
      for (const { source, version } of downs) {
        await pool.query(source.split('-- migrate:down')[1]!);
        await pool.query('DELETE FROM schema_migrations WHERE version=$1', [version]);
      }
    });
    await admin.query(`CREATE DATABASE ${oldCopy} TEMPLATE ${oldSaved}`);
    expect(file(oldCopy, 'carry-forward.sql', (text) => text, 'none', oldSaved).at(-1)).toMatch(
      /^carry forward finished/,
    );
  } finally {
    for (const database of [oldCopy, oldSaved]) await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
});
