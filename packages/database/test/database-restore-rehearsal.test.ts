import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolConfig } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { replayExpiry } from '../../../scripts/operations/backup-expiry.mts';
import { readMigrations } from '../../../scripts/operations/guarded-migration.mts';
import { exportErasureExclusions, importErasureExclusions } from '../../../scripts/privacy/restore-exclusions.mts';
import { reportPoolClientErrors } from '../src/client/pool-errors.js';
import { databaseRestoreFixture, type RestoreState } from './support/database-restore-fixture.js';

/**
 * The database restore runbook (deployment/m5-runtime/database-restore/README.md) on synthetic data, with the
 * shipped SQL files and tools. The steps run in order on one pair of databases and share their state.
 */
const tools = process.env.INSIGNIA_PG_BIN;
const required = process.env.INSIGNIA_REQUIRE_PG_TOOLS_TEST === '1';
const rehearse = it.runIf(Boolean(tools) || required);
// Longer than the 5 seconds that the carry waits for a lock, so that its own error shows.
vi.setConfig({ testTimeout: 30_000 });
const runbook = fileURLToPath(new URL('../../../deployment/m5-runtime/database-restore/', import.meta.url));
const migrations = readMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)));
const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const saved = `restore_present_${suffix}`;
const copy = `insignia_recovery_${suffix}`;
/** Deliberately left as the copy has them. A new table must be put here or in carry-forward.sql. */
const notCarried = [
  // A buyer starts again.
  ...['buyer_admission', 'buyer_commands', 'buyer_sessions', 'buyer_visitor_admission', 'cart_applications'],
  ...['design_drafts', 'quote_proposals'],
  // Renewed by the import of the erasures: old customer links and e-mails must not work again.
  ...['customer_artwork_epoch', 'customer_artwork_grants', 'customer_artwork_notifications'],
  'customer_artwork_submissions',
  // Repeated by the import of the erasures.
  ...['customer_asset_erasure_fences', 'customer_order_erasure_fences', 'customer_privacy_order_links'],
  ...['customer_privacy_receipts', 'customer_quote_erasure_fences', 'shop_privacy_fences', 'shop_privacy_finalization'],
  ...['shop_privacy_proof_key', 'shop_privacy_replays', 'shop_privacy_successor_decisions'],
  ...['uninstall_privacy_recoveries', 'uninstall_privacy_scopes'],
  // Records of finished work; the worker reads orders again from its older position.
  ...['idempotency_records', 'outbox_events', 'purchase_discovery_skips', 'purchase_reconciliation_cursors'],
  // The worker's place in a reinstalled shop's products: it goes on from the older place, or starts over.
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
const file = (database: string, name: string, change = (text: string) => text, skip = 'none') =>
  run(
    'psql',
    ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-v', `saved=${saved}`, '-v', `skip=${skip}`, '-d', address(database)],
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
const created: string[] = [];

beforeAll(async () => {
  if (!tools) {
    if (required) throw new Error('INSIGNIA_PG_BIN must name the PostgreSQL 18 programs');
    return;
  }
  directory = await mkdtemp(join(tmpdir(), 'database-restore-'));
  admin = connect({ connectionString: process.env.DATABASE_URL, max: 1 });
  if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname='insignia_release_owner'")).rowCount) {
    await admin.query('CREATE ROLE insignia_release_owner NOLOGIN');
    created.push('insignia_release_owner');
  }
  await admin.query(`CREATE DATABASE ${saved}`);
  const pool = connect({ connectionString: address(saved), max: 4 });
  try {
    await pool.query('CREATE TABLE public.schema_migrations(version character varying NOT NULL PRIMARY KEY)');
    for (const migration of migrations) {
      await pool.query(migration.source.split('-- migrate:down')[0]!);
      await pool.query('INSERT INTO public.schema_migrations VALUES($1)', [migration.version]);
    }
    await installQueue(address(saved));
    // As on production, where this table does not belong to the schema owner.
    await pool.query('ALTER TABLE public.trusted_release_records OWNER TO insignia_release_owner');
    const fixture = databaseRestoreFixture(pool);
    state = await fixture.before();
    // As every production deploy does.
    run('pg_dump', ['-d', address(saved), '-Fc', '-f', join(directory, 'copy.dump')]);
    changes = await fixture.after(state);
  } finally {
    await pool.end();
  }
}, 120_000);
afterAll(async () => {
  if (!admin) return;
  for (const database of [copy, saved]) await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  for (const role of created) await admin.query(`DROP ROLE ${role}`);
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
  // Without a damaged group the rest still holds together.
  expect(dryRun('config,orders')).toContain('purchase_orders|not carried|4|4|2|2|2');
  expect(file(copy, 'ready.sql')).toEqual(before);
  // Every table is carried, or left alone on purpose.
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
    'SELECT count(*) FROM trusted_release_records WHERE shop_id=$1',
    // Both orders with their designs and files, each still with the deadline the order gave it.
    'SELECT jsonb_agg(to_jsonb(p) ORDER BY purchase_id) FROM purchase_design_payloads p WHERE shop_id=$1',
    'SELECT jsonb_agg(to_jsonb(a) ORDER BY asset_id) FROM artwork_assets a WHERE shop_id=$1',
    'SELECT jsonb_agg(to_jsonb(e)) FROM purchase_artwork_events e WHERE shop_id=$1',
  ]) {
    const [restored, present] = await same(query, [sale.shopId]);
    expect(restored, query).toEqual(present);
  }
  // A publication that was taken back stays so.
  expect(
    await value(copy, 'SELECT count(*) FROM m5_current_publication_pointer WHERE shop_id=$1', [state.withdrawn]),
  ).toBe('0');
  // New rows do not collide with carried ones.
  expect(
    await value(
      copy,
      "SELECT nextval('trusted_release_records_record_seq_seq')>max(record_seq) FROM trusted_release_records",
    ),
  ).toBe(true);
  // A shop that came after the copy is there; an erased one still waits for step 6.
  for (const shopId of [changes.added, changes.addedAndErased.shopId])
    expect(await value(copy, 'SELECT count(*) FROM shops WHERE shop_id=$1', [shopId])).toBe('1');
  expect(await value(copy, 'SELECT count(*) FROM method_catalog WHERE shop_id=$1', [state.erasedLater.shopId])).toBe(
    '1',
  );
});

rehearse('steps 6 and 7: repeats every erasure and expiry since the copy', async () => {
  const envelope = await on(saved, exportErasureExclusions);
  const result = await on(copy, (pool) => importErasureExclusions(pool, envelope));
  expect(result.receipts).toBe(envelope.data.receipts.length);
  expect(
    await value(copy, 'SELECT count(*) FROM method_catalog WHERE shop_id=ANY($1::text[])', [
      [state.erasedLater.shopId, changes.addedAndErased.shopId, state.erasedBefore.shopId],
    ]),
  ).toBe('0');
  // Uninstalled and erased since the copy, or only erased since: drained here, without the webhook's body, also
  // when the present database had not finished.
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
  // Erased once and installed again: nothing of the first installation that the saved database already lost.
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
  const expiry = await on(copy, async (pool) => {
    const client = await pool.connect();
    try {
      return await replayExpiry(client);
    } finally {
      client.release();
    }
  });
  expect(expiry.databaseExpiryReplayed).toBe(true);
  expect(
    await value(copy, 'SELECT count(*) FROM purchase_offer_payloads WHERE shop_id=$1 AND erased_at IS NULL', [
      state.expiring,
    ]),
  ).toBe('0');
  // Webhooks that expired since the copy expire here too, with the same facts and route as in the saved database.
  const { expiringWebhooks } = state;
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
      // The erasure in step 6 already removed the orders of the returned and the erased shop.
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
