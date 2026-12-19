import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Kysely, sql } from 'kysely';
import { Pool, type PoolConfig } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { guardedMigrationSql, readMigrations } from '../../../scripts/operations/guarded-migration.mts';
import { exportErasureExclusions, importErasureExclusions } from '../../../scripts/privacy/restore-exclusions.mts';
import { createDatabase, type Database } from '../src/client/database.js';
import { reportPoolClientErrors } from '../src/client/pool-errors.js';
import { createCustomerPrivacyRepository } from '../src/repositories/customer-privacy.js';
import { createUninstallPrivacyRepository } from '../src/repositories/uninstall-privacy.js';
import {
  erasedRows,
  seededRows,
  uninstallWindowFixture,
  type WindowCase,
  type WindowShop,
} from './support/uninstall-window-fixture.js';

/**
 * The migration 88 runbook (deployment/m5-runtime/privacy-uninstall-window/README.md) on synthetic data, with the
 * shipped SQL files and guarded migrator. The steps run in order on one database and share its state.
 */
const tools = process.env.INSIGNIA_PG_BIN;
const required = process.env.INSIGNIA_REQUIRE_PG_TOOLS_TEST === '1';
const rehearse = it.runIf(Boolean(tools) || required);
const runbook = fileURLToPath(new URL('../../../deployment/m5-runtime/privacy-uninstall-window/', import.meta.url));
const migrations = readMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)));
const last = '20261215000300';
const version = '20261218000100';
const before = { rows: '87', last };

const name = `erasure_window_${randomUUID().replaceAll('-', '')}`;
const address = (database: string) => {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.href;
};
/** Dropping a database ends connections that a closed pool is still closing; without a listener that fails the run. */
const connect = (config: PoolConfig) => reportPoolClientErrors(new Pool(config), () => undefined);
function psql(input: string, database = name) {
  return execFileSync(join(tools!, 'psql'), ['-X', '-At', '-d', address(database)], {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
const file = (path: string, database = name) => psql(readFileSync(join(runbook, path), 'utf8'), database);
const guarded = (dryRun = false, database = name) =>
  psql(guardedMigrationSql(migrations, { ...before, dryRun, allowManual: true }).sql, database);
const previousRule = () => psql(execFileSync('sh', [join(runbook, 'previous-rule.sh')], { encoding: 'utf8' }));
/** A report's `a|b|n` lines as a map. */
const report = (path = 'preflight.sql', database = name) =>
  Object.fromEntries(
    file(path, database)
      .split('\n')
      .filter((line) => line.includes('|'))
      .map((line) => [line.slice(0, line.lastIndexOf('|')), line.slice(line.lastIndexOf('|') + 1)]),
  );

let admin: Pool;
let owner: Pool;
let db: Kysely<Database>;
let worker: Kysely<Database>;
let directory: string;
let f: ReturnType<typeof uninstallWindowFixture>;
let selected: WindowCase;
let held: WindowCase[];
let other: string;
let first: { shop: WindowShop; request: string };
let identifiers: string[];
const created: string[] = [];

beforeAll(async () => {
  if (!tools) {
    if (required) throw new Error('INSIGNIA_PG_BIN must name the PostgreSQL 18 programs');
    return;
  }
  admin = connect({ connectionString: process.env.DATABASE_URL, max: 1 });
  for (const role of ['insignia_worker', 'insignia_queue_consume'])
    if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      created.push(role);
    }
  if (created.length === 2) await admin.query('GRANT insignia_queue_consume TO insignia_worker');
  await admin.query(`CREATE DATABASE ${name}`);
  directory = await mkdtemp(join(tmpdir(), 'ew-'));
  owner = connect({ connectionString: address(name), max: 4 });
  await owner.query(
    'CREATE TABLE public.schema_migrations(version character varying NOT NULL,CONSTRAINT schema_migrations_pkey PRIMARY KEY(version))',
  );
  for (const migration of migrations.filter((item) => item.version <= last)) {
    await owner.query(migration.source.split('-- migrate:down')[0]!);
    await owner.query('INSERT INTO public.schema_migrations VALUES($1)', [migration.version]);
  }
  await owner.query('GRANT USAGE ON SCHEMA public TO insignia_worker');
  // The grants read on staging and production: recovery is granted to the worker and, again, to its parent role.
  await owner.query(
    'GRANT EXECUTE ON FUNCTION public.recover_pending_uninstall_privacy(integer) TO insignia_worker,insignia_queue_consume',
  );
  await owner.query(
    'GRANT EXECUTE ON FUNCTION public.finalize_pending_shop_privacy(integer) TO insignia_queue_consume',
  );
  db = createDatabase(owner);
  worker = createDatabase(
    connect({ connectionString: address(name), max: 1, options: '-c role=insignia_worker -c search_path=public' }),
  );
  f = uninstallWindowFixture(db);
  selected = await f.window();
  held = [
    await f.window({}, { generic: null }),
    await f.window({ uninstall: '5 minutes 1 microsecond' }),
    // Only the first of these two is selected once its 48 hours are over.
    await f.window({ inactiveHours: 47 }),
    await f.window({ inactiveHours: 47 }, { generic: null }),
  ];
  // Uninstalled in its first installation, with a shop/redact the worker has not processed yet.
  const shop = await f.createShop();
  await owner.query("INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'First')", [
    shop.shopId,
  ]);
  await f.privateUninstall(shop, 1);
  first = { shop, request: await f.receive(shop, 'shop/redact') };
  // A second, active tenant that must stay untouched.
  other = (await f.createShop()).shopId;
  await f.credential({ shopId: other, shopDomain: '', shopifyShopId: '' }, 1);
  await owner.query("INSERT INTO method_catalog(shop_id,method_id,name) VALUES($1,gen_random_uuid(),'Other')", [other]);
  identifiers = [selected, ...held].flatMap((item) => [
    item.shop.shopId,
    item.shop.shopDomain,
    item.shop.shopifyShopId,
    item.request,
  ]);
}, 120_000);

afterAll(async () => {
  if (!tools) return;
  await worker?.destroy();
  await db?.destroy();
  for (const database of [name, `${name}_restored`, `${name}_practice`])
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  for (const role of created.reverse()) await admin.query(`DROP ROLE ${role}`);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
});

const isHeld = {
  'verdict|SELECTED_BY_CURRENT_RULE': '0',
  'verdict|SELECTED_BY_NEW_RULE': '1',
  'verdict|HELD': '4',
  'held|GENERIC_UNINSTALL_MISSING': '2',
  'held|GRACE_NOT_ELAPSED': '2',
  'held|PRIVATE_PROOF_TOO_LATE': '1',
  held_for_now: '1',
  'selected|shops': '1',
  'selected|latest_generation': '1',
  'selected|earlier_generation_ready': '1',
  'rows|shop_credentials': '1',
  'rows|product_configs': '1',
  'rows|config_revisions': '1',
  'rows|method_catalog': '2',
  'rows|merchant_preferences': '1',
  'rows|idempotency_records': '8',
  'rows|installation_generations': '2',
};
/** Only proof and accounting rows are left; every table that held merchant data is gone from this list. */
const finished = {
  'decided|shops': '1',
  'generations|drained': '2',
  'identity|erased': '1',
  'rows|customer_privacy_receipts': '1',
  'rows|generic_uninstall_scopes': '2',
  'rows|inbox_messages': '2',
  'rows|installation_generations': '2',
  'rows|shop_privacy_fences': '2',
  'rows|shop_privacy_finalization': '2',
  'rows|shop_privacy_identity': '1',
  'rows|shop_privacy_successor_decisions': '1',
  'rows|shops': '1',
  'rows|uninstall_privacy_recoveries': '1',
  'rows|uninstall_privacy_scopes': '1',
};
const functions = async () =>
  (
    await owner.query(
      "SELECT p.oid::regprocedure::text AS name,pg_get_functiondef(p.oid) AS body,p.proacl::text AS acl FROM pg_proc p WHERE pronamespace='public'::regnamespace AND prokind='f' ORDER BY 1",
    )
  ).rows;
const otherRows = async () => ({
  credentials: await f.count('shop_credentials', other),
  methods: await f.count('method_catalog', other),
});
const recover = () => createUninstallPrivacyRepository(worker).recoverPending(100);

rehearse('1. the shipped rule holds the case and the preflight names it on ledger 87', async () => {
  expect(await recover()).toBe(0);
  expect(await f.decisions(selected.shop.shopId)).toEqual([]);
  expect(await f.merchantRows(selected.shop.shopId)).toEqual(seededRows);
  const output = file('preflight.sql');
  for (const identifier of identifiers) expect(output).not.toContain(identifier);
  const lines = report();
  expect(lines).toMatchObject({ ...isHeld, 'ledger|87': last, rule_installed: 'false' });
  expect(lines).not.toHaveProperty('rule_agrees');
});

rehearse('1b. the preflight warns about a proven uninstall whose deactivation has not run yet', async () => {
  // The uninstall proof is stored, but the queue job that deactivates the installation is late.
  const waiting = [held[2]!.shop.shopId, held[3]!.shop.shopId];
  const { rows } = await owner.query(
    'SELECT shop_id,generation,deactivated_at::text FROM installation_generations WHERE shop_id=ANY($1) AND generation=2',
    [waiting],
  );
  await owner.query('UPDATE installation_generations SET deactivated_at=NULL WHERE shop_id=ANY($1) AND generation=2', [
    waiting,
  ]);
  try {
    expect(report()).toMatchObject({ 'held|STILL_ACTIVE': '2', held_for_now: '1', 'selected|shops': '1' });
  } finally {
    for (const row of rows)
      await owner.query('UPDATE installation_generations SET deactivated_at=$3 WHERE shop_id=$1 AND generation=$2', [
        row.shop_id,
        row.generation,
        row.deactivated_at,
      ]);
  }
  expect(report()).toMatchObject(isHeld);
});

rehearse('2. the pause stops recovery and the finalizer, and the dry run changes nothing', async () => {
  execFileSync(join(tools!, 'pg_dump'), ['-Fc', '-f', join(directory, 'before.dump'), '-d', address(name)]);
  const granted = await functions();
  expect(file('pause.sql')).toContain('running_erasure|0');
  file('resume.sql');
  expect(await functions()).toEqual(granted);
  expect(file('pause.sql')).toContain('running_erasure|0');
  const shipped = await functions();
  expect(() => guardedMigrationSql(migrations, before)).toThrow('is marked insignia:manual-apply');
  expect(guarded(true)).toContain(`87|${last}`);
  expect(await functions()).toEqual(shipped);
});

rehearse('3. the guarded apply selects exactly that case, and the previous rule can be restored', async () => {
  const shipped = await functions();
  expect(guarded()).toContain(`88|${version}`);
  expect(report()).toMatchObject({ ...isHeld, [`ledger|88`]: version, rule_installed: 'true', rule_agrees: 'true' });
  expect(previousRule()).toContain(`87|${last}`);
  expect(await functions()).toEqual(shipped);
  expect(guarded()).toContain(`88|${version}`);
  expect(() => guarded()).toThrow('ledger guard');
});

rehearse('4. the selected case is not erased while paused', async () => {
  await expect(recover()).rejects.toThrow('permission denied');
  expect(await createCustomerPrivacyRepository(worker).finalizePendingShops()).toEqual({});
  expect(await f.merchantRows(selected.shop.shopId)).toEqual(seededRows);
});

rehearse('4b. the pause does not stop direct staging for a shop uninstalled in its first installation', async () => {
  const client = await owner.connect();
  try {
    await client.query('BEGIN'); // rolled back: the later steps do not include this shop
    // The grant production gives in scripts/privacy/runtime-grants.sql.
    await client.query(
      'GRANT EXECUTE ON FUNCTION public.process_customer_privacy_inbox(uuid) TO insignia_queue_consume',
    );
    await client.query('SET LOCAL ROLE insignia_worker');
    const staged = await client.query('SELECT public.process_customer_privacy_inbox($1) AS result', [first.request]);
    expect(staged.rows[0].result).toMatchObject({ kind: 'SHOP_ERASURE_STAGED' });
    await client.query('RESET ROLE');
    const left = await client.query(
      `SELECT (SELECT count(*)::int FROM shop_privacy_fences WHERE shop_id=$1) AS fences,
        (SELECT count(*)::int FROM method_catalog WHERE shop_id=$1) AS methods`,
      [first.shop.shopId],
    );
    expect(left.rows).toEqual([{ fences: 1, methods: 0 }]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

rehearse('4c. the practice run erases the case in an isolated copy and refuses any other database', async () => {
  const copy = `${name}_practice`;
  await admin.query(`CREATE DATABASE ${copy}`);
  execFileSync(join(tools!, 'pg_restore'), ['-e', '-d', address(copy), join(directory, 'before.dump')]);
  file('pause.sql', copy);
  expect(guarded(false, copy)).toContain(`88|${version}`);
  expect(report('preflight.sql', copy)).toMatchObject({ ...isHeld, rule_agrees: 'true' });
  file('resume.sql', copy);

  const login = `practice_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE ROLE ${login} LOGIN`);
  const url = new URL(address(copy));
  url.username = login;
  const live = connect({ connectionString: url.href, max: 1 });
  const copied = connect({ connectionString: address(copy), max: 1 });
  try {
    // An open data request also ends on its own, so the case that only waits still counts.
    await uninstallWindowFixture(createDatabase(copied)).receive(held[2]!.shop, 'customers/data_request');
    expect(report('preflight.sql', copy)).toMatchObject({ ...isHeld, 'held|OPEN_DATA_REQUEST': '1' });
    expect(() => file('practice-run.sql', copy)).toThrow('not started as a practice copy');
    await admin.query(`ALTER DATABASE ${copy} SET insignia.practice_copy='on'`); // the runbook sets it for the server
    await live.query('SELECT 1');
    expect(() => file('practice-run.sql', copy)).toThrow('this is a live database');
    expect(report('verify.sql', copy)).toEqual({ 'decided|shops': '0' });
  } finally {
    await copied.end();
    await live.end();
    await admin.query(`DROP ROLE ${login}`);
  }

  file('practice-run.sql', copy);
  expect(report('verify.sql', copy)).toEqual(finished);
  // The database the copy was taken from is untouched.
  expect(await f.decisions(selected.shop.shopId)).toEqual([]);
  expect(await f.merchantRows(selected.shop.shopId)).toEqual(seededRows);
});

rehearse('5. after the resume one pass decides one shop and the finalizer drains both generations', async () => {
  const others = await otherRows();
  file('resume.sql');
  expect(await recover()).toBe(1);
  // The fence itself already deleted these: a pause of the finalizer alone comes too late.
  expect(await f.merchantRows(selected.shop.shopId)).toMatchObject({ method_catalog: 0, merchant_preferences: 0 });
  expect(() => previousRule()).toThrow('shop erasure under the uninstall window has started');
  const finalizer = createCustomerPrivacyRepository(worker);
  for (let pass = 0; pass < 200 && (await f.drained(selected.shop.shopId)).length < 2; pass++) {
    await f.confirmQueueCleanup(selected.shop.shopId);
    await finalizer.finalizePendingShops();
  }
  expect(await f.drained(selected.shop.shopId)).toEqual(['1', '2']);
  expect(await f.merchantRows(selected.shop.shopId)).toEqual(erasedRows);
  const verified = file('verify.sql');
  for (const identifier of identifiers) expect(verified).not.toContain(identifier);
  expect(report('verify.sql')).toEqual(finished);
  expect(await recover()).toBe(0);
  for (const item of held) {
    expect(await f.decisions(item.shop.shopId)).toEqual([]);
    expect(await f.merchantRows(item.shop.shopId)).toEqual(seededRows);
  }
  expect(await otherRows()).toEqual(others);
  expect(report()).toMatchObject({
    'verdict|SELECTED_BY_NEW_RULE': '0',
    'verdict|HELD': '4',
    held_for_now: '1',
    'selected|shops': '0',
    rule_agrees: 'true',
  });
});

rehearse('6. a backup from before the migration takes 88 first and then replays the erasure', async () => {
  const restored = `${name}_restored`;
  const exclusions = await exportErasureExclusions(owner);
  expect(exclusions.format).toBe('insignia-privacy-erasure-exclusions-v2');
  expect(exclusions.data.successorDecisions).toHaveLength(1);
  await admin.query(`CREATE DATABASE ${restored}`);
  execFileSync(join(tools!, 'pg_restore'), ['-e', '-d', address(restored), join(directory, 'before.dump')]);
  const use = async <T>(run: (pool: Pool) => Promise<T>) => {
    const pool = connect({ connectionString: address(restored), max: 4 });
    try {
      return await run(pool);
    } finally {
      await pool.end();
    }
  };
  const shop = selected.shop.shopId;
  await use(async (pool) => {
    expect(await uninstallWindowFixture(createDatabase(pool)).merchantRows(shop)).toEqual(seededRows);
  });
  await use((pool) =>
    expect(importErasureExclusions(pool, exclusions)).rejects.toThrow('Erasure restore HOLD: schema owner required'),
  );
  expect(guarded(false, restored)).toContain(`88|${version}`);
  await use((pool) => importErasureExclusions(pool, exclusions));
  await use(async (pool) => {
    const copy = uninstallWindowFixture(createDatabase(pool));
    await copy.drain(shop);
    expect(await copy.drained(shop)).toEqual(['1', '2']);
    expect(await copy.merchantRows(shop)).toEqual(erasedRows);
    for (const item of held) expect(await copy.merchantRows(item.shop.shopId)).toEqual(seededRows);
    expect(await copy.count('shop_credentials', other)).toBe(1);
    expect(
      (
        await sql<{ n: number }>`SELECT public.recover_pending_uninstall_privacy(100) AS n`.execute(
          createDatabase(pool),
        )
      ).rows[0]?.n,
    ).toBe(0);
  });
});
