import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { guardedMigrationSql, marksManualApply, readMigrations } from './guarded-migration.mts';

const migrationsDir = fileURLToPath(new URL('../../packages/database/migrations/', import.meta.url));
const migrations = readMigrations(migrationsDir);
const versions = migrations.map(({ version }) => version);
const [first, second, third] = versions;
assert.ok(first && second && third);

test('the next migration after the expected ledger is applied in one guarded transaction', () => {
  const { version, sql } = guardedMigrationSql(migrations, { rows: '2', last: second });
  assert.equal(version, third);
  const lines = sql.split('\n');
  assert.deepEqual(lines.slice(0, 3), ['\\set ON_ERROR_STOP 1', 'BEGIN;', "SET LOCAL lock_timeout = '5s';"]);
  // Before: the ledger is exactly the first two migrations; after: the first three.
  assert.ok(lines[3]?.includes(`ARRAY['${first}','${second}']::text[]`));
  assert.ok(lines[3]?.includes("RAISE EXCEPTION 'ledger guard'"));
  const body = readFileSync(join(migrationsDir, migrations[2]?.file ?? ''), 'utf8');
  const up = body.slice(body.indexOf('-- migrate:up') + '-- migrate:up'.length, body.indexOf('-- migrate:down'));
  assert.ok(sql.includes(up.trim()));
  assert.ok(!sql.includes('-- migrate:down'));
  assert.ok(sql.includes(`INSERT INTO public.schema_migrations(version) VALUES ('${third}');`));
  assert.ok(sql.includes(`ARRAY['${first}','${second}','${third}']::text[]`));
  assert.ok(sql.includes("RAISE EXCEPTION 'ledger post-guard'"));
  assert.deepEqual(lines.slice(-3), ['COMMIT;', 'SELECT count(*), max(version) FROM public.schema_migrations;', '']);
  assert.equal(sql.match(/^(?:BEGIN|COMMIT|ROLLBACK);$/gm)?.length, 2);
});

test('a dry run rolls the same transaction back', () => {
  const apply = guardedMigrationSql(migrations, { rows: '2', last: second }).sql;
  const dry = guardedMigrationSql(migrations, { rows: '2', last: second, dryRun: true }).sql;
  assert.equal(dry, apply.replace(/^COMMIT;$/m, 'ROLLBACK;'));
});

test('an expected ledger that does not match the shipped migrations is refused before any SQL', () => {
  const last = versions.at(-1) ?? '';
  for (const [rows, at, error] of [
    ['3', second, /ledger of 3 rows cannot end at/],
    ['1', second, /ledger of 1 rows cannot end at/],
    ['2', '20990101000000', /not a migration in this image/],
    [String(versions.length), last, /already holds every migration in this image/],
    ['2a', second, /rows must be a whole number/],
    ['2', `${second}'`, /last version must be 14 digits/],
    ['2', '', /last version must be 14 digits/],
  ] as const)
    assert.throws(() => guardedMigrationSql(migrations, { rows, last: at }), error);
});

test('a migration that opts out of transactions, or lacks its up block, is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'insignia-guarded-'));
  try {
    writeFileSync(join(dir, '20260101000000_a.sql'), '-- migrate:up\nSELECT 1;\n-- migrate:down\n');
    writeFileSync(join(dir, '20260101000100_b.sql'), '-- migrate:up transaction:false\nSELECT 1;\n-- migrate:down\n');
    writeFileSync(join(dir, '20260101000200_c.sql'), 'SELECT 1;\n');
    writeFileSync(join(dir, 'README.md'), 'not a migration\n');
    const local = readMigrations(dir);
    assert.deepEqual(
      local.map(({ version }) => version),
      ['20260101000000', '20260101000100', '20260101000200'],
    );
    assert.throws(() => guardedMigrationSql(local, { rows: '1', last: '20260101000000' }), /transaction:false/);
    assert.throws(() => guardedMigrationSql(local, { rows: '2', last: '20260101000100' }), /no -- migrate:up block/);
    // dbmate also reads `--migrate:down`; its down block must never run in the up transaction.
    writeFileSync(join(dir, '20260101000300_d.sql'), '--migrate:up\nSELECT 1;\n--  migrate:down\nDROP TABLE x;\n');
    const variant = guardedMigrationSql(readMigrations(dir), { rows: '3', last: '20260101000200' }).sql;
    assert.ok(variant.includes('SELECT 1;') && !variant.includes('DROP TABLE'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a migration marked for manual apply is refused unless the operator allows it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'insignia-guarded-manual-'));
  try {
    writeFileSync(join(dir, '20260101000000_a.sql'), '-- migrate:up\nSELECT 1;\n-- migrate:down\n');
    writeFileSync(
      join(dir, '20260101000100_b.sql'),
      '-- insignia:manual-apply needs a role from private custody\n-- migrate:up\nSELECT 2;\n-- migrate:down\n',
    );
    writeFileSync(join(dir, '20260101000200_c.sql'), '-- migrate:up\nSELECT 3;\n-- migrate:down\n');
    const local = readMigrations(dir);
    assert.throws(
      () => guardedMigrationSql(local, { rows: '1', last: '20260101000000' }),
      /20260101000100_b\.sql is marked insignia:manual-apply/,
    );
    const manual = guardedMigrationSql(local, { rows: '1', last: '20260101000000', allowManual: true });
    assert.equal(manual.version, '20260101000100');
    assert.ok(manual.sql.includes('SELECT 2;'));
    // A file without the marker gives the same SQL either way.
    assert.equal(
      guardedMigrationSql(local, { rows: '2', last: '20260101000100' }).sql,
      guardedMigrationSql(local, { rows: '2', last: '20260101000100', allowManual: true }).sql,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the isolated shop-erasure migration stays outside automatic staging applies', () => {
  const rehearsal = '20261216000100_shop_erasure_operator.sql';
  assert.deepEqual(
    migrations.filter(({ source }) => marksManualApply(source)).map(({ file }) => file),
    [rehearsal],
  );
  const index = migrations.findIndex(({ file }) => file === rehearsal);
  assert.throws(
    () => guardedMigrationSql(migrations, { rows: String(index), last: versions[index - 1] ?? '' }),
    /marked insignia:manual-apply/,
  );
});

test('operator rehearsal uses explicit PostgreSQL catalog references and fixed search paths', () => {
  const migration = migrations.find(({ file }) => file === '20261216000100_shop_erasure_operator.sql');
  assert.ok(migration);
  const up = migration.source.split('-- migrate:down')[0];
  assert.ok(up);
  assert.doesNotMatch(up, /\b(?:FROM|JOIN)\s+pg_\w+\b(?!\.)/i);
  const paths = [...up.matchAll(/\bSET search_path=([^\s]+)/g)].map((match) => match[1]);
  assert.equal(paths.length, up.match(/^CREATE (?:OR REPLACE )?FUNCTION /gm)?.length);
  for (const path of paths) assert.match(path ?? '', /^pg_catalog,(?:public,)?pg_temp$/);
});

test('the manual-apply marker fails closed: any spelling anywhere in the file is refused', () => {
  const first = { version: '20260101000000', file: '20260101000000_a.sql', source: '-- migrate:up\nSELECT 1;\n' };
  for (const source of [
    '-- migrate:up\n-- unlike -- insignia:manual-apply, this runs automatically\nSELECT 2;\n',
    '-- insignia:manual-apply: needs psql variables\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual-apply.\n-- migrate:up\nSELECT 2;\n',
    '-- INSIGNIA:MANUAL-APPLY\n-- migrate:up\nSELECT 2;\n',
    '-- migrate:up\n    -- insignia:manual-apply\nSELECT 2;\n',
    '﻿-- insignia:manual-apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia: manual-apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual_apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia : manual apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manualapply\n-- migrate:up\nSELECT 2;\n',
    '/* insignia:manual-apply */\n-- migrate:up\nSELECT 2;\n',
    '-- migrate:up\nSELECT 2; /* Insignia:Manual-Apply */\n',
    '-- insignia manual-apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia::manual-apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual - apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual\u2013apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual\u00adapply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual\u200bapply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual\u200b-apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:manual-\n-- apply\n-- migrate:up\nSELECT 2;\n',
    '-- insignia:\uff4d\uff41\uff4e\uff55\uff41\uff4c-apply\n-- migrate:up\nSELECT 2;\n',
  ]) {
    assert.ok(marksManualApply(source), JSON.stringify(source));
    const next = { version: '20260101000100', file: '20260101000100_b.sql', source };
    assert.throws(
      () => guardedMigrationSql([first, next], { rows: '1', last: '20260101000000' }),
      /is marked insignia:manual-apply/,
      JSON.stringify(source),
    );
    assert.ok(guardedMigrationSql([first, next], { rows: '1', last: '20260101000000', allowManual: true }).sql);
  }
});

test('--allow-manual is passed through by the command, and anything but the two options is refused', () => {
  const script = fileURLToPath(new URL('./guarded-migration.mts', import.meta.url));
  const both = spawnSync(process.execPath, [script, '2', second, '--allow-manual', '--dry-run'], { encoding: 'utf8' });
  assert.equal(both.status, 0, both.stderr);
  assert.equal(both.stdout, guardedMigrationSql(migrations, { rows: '2', last: second, dryRun: true }).sql);
  for (const args of [
    ['2', second, '--force'],
    ['2', second, '--allow-manual=1'],
    ['2', second, '-n'],
    ['2', second, ''],
    ['--dry-run', '2', second],
    ['--allow-manual', '2', second],
    ['-n', '2', second],
    ['', '2', second],
    ['2', '-n', second],
  ]) {
    const refused = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(refused.status, 2, JSON.stringify(args));
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /Usage: /);
  }
});

test('the command prints only SQL on stdout and names the migration on stderr', () => {
  const script = fileURLToPath(new URL('./guarded-migration.mts', import.meta.url));
  const ok = spawnSync(process.execPath, [script, '2', second, '--dry-run'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, guardedMigrationSql(migrations, { rows: '2', last: second, dryRun: true }).sql);
  assert.match(ok.stderr, new RegExp(`dry run of ${third}_`));
  const bad = spawnSync(process.execPath, [script, '2'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /Usage: /);
});

// Real PostgreSQL: the guarded path must leave the same schema as `dbmate up`, refuse a wrong ledger
// without changing anything, and roll a dry run back.
const database = process.env.DATABASE_URL;
const pgBin = (name: string) => (process.env.INSIGNIA_PG_BIN ? join(process.env.INSIGNIA_PG_BIN, name) : name);
test('on PostgreSQL the guarded path builds the same schema as dbmate up', {
  skip: !database && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 300_000,
}, () => {
  assert.ok(database, 'DATABASE_URL is required');
  const url = (name: string) => {
    const parsed = new URL(database);
    parsed.pathname = `/${name}`;
    return parsed.toString();
  };
  // A bare database name keeps DATABASE_URL's host, port and credentials (CI connects over TCP, not the socket).
  const psql = (target: string, input: string) =>
    spawnSync(
      pgBin('psql'),
      ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', target.includes('://') ? target : url(target)],
      {
        input,
        encoding: 'utf8',
      },
    );
  const run = (target: string, input: string) => {
    const result = psql(target, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const suffix = `${process.pid}_${Date.now()}`;
  const [viaDbmate, viaGuard] = [`insignia_dbmate_${suffix}`, `insignia_guarded_${suffix}`];
  const dbmate = (target: string, dir: string) => {
    const result = spawnSync(
      'corepack',
      ['pnpm', 'exec', 'dbmate', '--no-dump-schema', '--migrations-dir', dir, '--url', url(target), 'up'],
      { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  const firstOnly = mkdtempSync(join(tmpdir(), 'insignia-guarded-first-'));
  try {
    for (const name of [viaDbmate, viaGuard]) run(database, `CREATE DATABASE ${name};`);
    dbmate(viaDbmate, migrationsDir);
    // dbmate creates the ledger and applies the first migration; the guarded path applies the rest.
    mkdirSync(firstOnly, { recursive: true });
    copyFileSync(join(migrationsDir, migrations[0]?.file ?? ''), join(firstOnly, migrations[0]?.file ?? ''));
    dbmate(viaGuard, firstOnly);
    const ledger = (target: string) =>
      run(target, "SELECT string_agg(version, ',' ORDER BY version) FROM public.schema_migrations;\n");
    // A wrong expectation and a dry run change nothing.
    const wrong = psql(viaGuard, guardedMigrationSql(migrations, { rows: '2', last: second }).sql);
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /ledger guard/);
    run(viaGuard, guardedMigrationSql(migrations, { rows: '1', last: first, dryRun: true }).sql);
    assert.match(ledger(viaGuard), new RegExp(`^\\s*${first}\\s*$`, 'm'));
    // A migration marked for manual apply is applied by hand with --allow-manual; the schema must still match.
    for (let index = 1; index < migrations.length; index += 1) {
      const expected = { rows: String(index), last: versions[index - 1] ?? '', allowManual: true };
      run(viaGuard, guardedMigrationSql(migrations, expected).sql);
    }
    assert.equal(ledger(viaGuard), ledger(viaDbmate));
    // Same tables, columns, constraints, indexes, functions, roles' grants and policies.
    const catalog = `SELECT md5(string_agg(item, E'\\n' ORDER BY item)) FROM (
          SELECT format('%s.%s %s %s %s', table_schema, table_name, column_name, data_type, column_default) AS item
            FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT format('%s %s', conrelid::regclass, pg_get_constraintdef(oid)) FROM pg_constraint
            WHERE connamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT format('%s %s %s', p.oid::regprocedure, md5(p.prosrc), p.proacl) FROM pg_proc p
            WHERE p.pronamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT format('%s %s %s', c.oid::regclass, c.relkind, c.relacl) FROM pg_class c
            WHERE c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          UNION ALL SELECT format('%s %s %s', schemaname, tablename, policyname) FROM pg_policies
          UNION ALL SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE NOT t.tgisinternal
          UNION ALL SELECT format('%s %s', c.oid::regclass, pg_get_viewdef(c.oid)) FROM pg_class c
            WHERE c.relkind IN ('v', 'm') AND c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT format('%s.%s %s', a.attrelid::regclass, a.attname, a.attacl) FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            WHERE a.attacl IS NOT NULL AND c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT format('%s owner %s', c.oid::regclass, pg_get_userbyid(c.relowner)) FROM pg_class c
            WHERE c.relnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          UNION ALL SELECT format('%s owner %s', p.oid::regprocedure, pg_get_userbyid(p.proowner)) FROM pg_proc p
            WHERE p.pronamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema')
          UNION ALL SELECT format('type %s %s', t.typnamespace::regnamespace, t.typname) FROM pg_type t
            WHERE t.typnamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          UNION ALL SELECT format('schema %s %s %s', nspname, pg_get_userbyid(nspowner), nspacl) FROM pg_namespace
          UNION ALL SELECT format('role %s %s %s', rolname, rolcanlogin, rolinherit) FROM pg_roles
          UNION ALL SELECT format('member %s %s', roleid::regrole, member::regrole) FROM pg_auth_members
        ) items;\n`;
    assert.equal(run(viaGuard, catalog), run(viaDbmate, catalog));
    // Applied a second time, the guard refuses: the ledger no longer matches.
    const again = psql(
      viaGuard,
      guardedMigrationSql(migrations, {
        rows: String(versions.length - 1),
        last: versions.at(-2) ?? '',
        allowManual: true,
      }).sql,
    );
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /ledger guard/);
  } finally {
    rmSync(firstOnly, { recursive: true, force: true });
    for (const name of [viaDbmate, viaGuard]) psql(database, `DROP DATABASE IF EXISTS ${name} WITH (FORCE);`);
  }
});

test('the shipped migrations are the files dbmate reads', () => {
  assert.deepEqual(
    migrations.map(({ file }) => file),
    readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort(),
  );
});
