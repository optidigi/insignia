import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from 'pg';
import { fixtureOwnerConnection } from './connection.mts';
import { createRestoreScratch, validateRestoreScratch } from './restore-scratch.mts';

const root = resolve(import.meta.dirname, '../..');
const launcher = join(root, 'scripts/database/isolated.mts');
const tools = join(homedir(), 'tmp');
const fixtureVersion = 'insignia-shop-erasure-rehearsal-v1';

function run(file: string, args: string[], env = process.env) {
  execFileSync(file, args, { cwd: root, env, stdio: 'inherit' });
}

async function rehearseInOwnedCluster(scratch: string, restoreScratch?: string) {
  if (restoreScratch) await validateRestoreScratch(restoreScratch);
  const address = process.env.DATABASE_URL;
  assert(address, 'Owned PostgreSQL18 fixture required');
  const config = await fixtureOwnerConnection(address);
  assert.equal(dirname(dirname(config.host)), scratch, 'Database socket must belong to this rehearsal');

  const client = new Client({ ...config, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const local = await client.query<{ fresh: boolean }>(
      `SELECT current_user='insignia_local' AND session_user=current_user
        AND current_setting('server_version_num')::integer/10000=18
        AND current_setting('listen_addresses')='' AND inet_server_addr() IS NULL
        AND current_setting('unix_socket_directories')=$1
        AND to_regclass('public.schema_migrations') IS NULL
        AND to_regnamespace('shop_erasure_operator') IS NULL AS fresh`,
      [config.host],
    );
    assert.equal(local.rows[0]?.fresh, true, 'Fresh isolated PostgreSQL18 database required');

    const migrationFiles = await readdir(join(root, 'packages/database/migrations'));
    const expected = migrationFiles
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((file) => file.slice(0, 14));
    assert.equal(expected.length, 87);
    assert.equal(expected.at(-1), '20261215000300');

    run('corepack', ['pnpm', 'db:migrate']);
    run(process.execPath, [join(root, 'scripts/database/install-queue.mts')], {
      ...process.env,
      INSIGNIA_QUEUE_OWNER_INSTALL: 'explicit-reviewed-owner-operation',
    });

    const ledger = async () =>
      (
        await client.query<{ version: string }>('SELECT version FROM public.schema_migrations ORDER BY version')
      ).rows.map(({ version }) => version);
    assert.deepEqual(await ledger(), expected);
    await client.query(`
      CREATE ROLE insignia_runtime NOLOGIN;
      CREATE ROLE insignia_queue_consume NOLOGIN;
      ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO insignia_runtime,insignia_queue_consume;
      ALTER DEFAULT PRIVILEGES GRANT ALL PRIVILEGES ON TABLES TO insignia_runtime,insignia_queue_consume;
      ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO insignia_runtime,insignia_queue_consume;
    `);
    await client.query(await readFile(new URL('./authority.sql', import.meta.url), 'utf8'));
    assert.equal(
      (await client.query<{ version: string }>('SELECT shop_erasure_operator.fixture_version() AS version')).rows[0]
        ?.version,
      fixtureVersion,
    );
    assert.deepEqual(await ledger(), expected);
  } finally {
    await client.end();
  }

  const report = join(scratch, 'vitest.json');
  run(
    'corepack',
    [
      'pnpm',
      'test:database',
      restoreScratch ? 'shop-erasure-restore' : 'shop-erasure-operator',
      '--reporter=default',
      '--reporter=json',
      '--outputFile.json',
      report,
    ],
    {
      ...process.env,
      SHOP_ERASURE_RESTORE_REHEARSAL: restoreScratch ? '1' : undefined,
      SHOP_ERASURE_REHEARSAL: restoreScratch ? undefined : '1',
      INSIGNIA_SHOP_RESTORE_SCRATCH: restoreScratch,
    },
  );
  const result = JSON.parse(await readFile(report, 'utf8')) as {
    success: boolean;
    numTotalTests: number;
    numPassedTests: number;
  };
  assert(
    result.success && result.numTotalTests > 0 && result.numPassedTests === result.numTotalTests,
    'Every operator rehearsal test must run and pass',
  );
}

async function rehearse(restoreOnly: boolean) {
  run('corepack', ['pnpm', '--workspace-concurrency=1', '--filter', '@insignia/worker...', 'build']);
  let directory: string | undefined;
  let directoryIdentity: Awaited<ReturnType<typeof lstat>> | undefined;
  let restoreScratch: Awaited<ReturnType<typeof createRestoreScratch>> | undefined;
  let child: ChildProcess | undefined;
  let interrupted: 'SIGTERM' | 'SIGINT' | undefined;
  function interrupt(signal: 'SIGTERM' | 'SIGINT') {
    if (interrupted) return;
    interrupted = signal;
    // flock --no-fork execs the isolated launcher. Signal its PID so it can
    // stop its test process group and shut PostgreSQL down before we clean.
    child?.kill('SIGTERM');
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    await mkdir(tools, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(tools, 'insignia-shop-erasure-'));
    directoryIdentity = await lstat(directory);
    if (restoreOnly) {
      restoreScratch = await createRestoreScratch();
      console.log(
        JSON.stringify({
          kind: 'SHOP_ERASURE_SCRATCH',
          restoreScratch: restoreScratch.path,
          postgresScratch: directory,
        }),
      );
    }
    if (interrupted) return;
    const args = [
      '--no-fork',
      join(tools, 'insignia-1032-db.lock'),
      process.execPath,
      launcher,
      '--password-auth',
      '--',
      process.execPath,
      import.meta.filename,
      '--owned-child',
      directory,
      ...(restoreScratch ? [restoreScratch.path] : []),
    ];
    await new Promise<void>((resolveChild, reject) => {
      child = spawn('flock', args, {
        cwd: root,
        env: { ...process.env, TMPDIR: directory },
        stdio: 'inherit',
        detached: true,
      });
      child.once('error', reject);
      child.once('close', (code, signal) =>
        code === 0 || interrupted ? resolveChild() : reject(new Error(`Owned rehearsal failed (${signal ?? code})`)),
      );
    });
  } finally {
    try {
      await restoreScratch?.clean();
    } finally {
      try {
        // The isolated launcher owns the cluster. Leave anything it kept after
        // a shutdown failure in place, while always cleaning the separate tmpfs.
        if (directory && directoryIdentity) {
          const current = await lstat(directory);
          assert(
            current.isDirectory() && current.dev === directoryIdentity.dev && current.ino === directoryIdentity.ino,
            'PostgreSQL scratch identity changed',
          );
          if (!(await readdir(directory)).some((name) => name.startsWith('insignia-isolated-pg-')))
            await rm(directory, { recursive: true });
        }
      } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
        if (interrupted) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
      }
    }
  }
}

const [mode, scratch, restoreScratch, ...extra] = process.argv.slice(2);
if (mode === '--owned-child' && scratch && !extra.length) {
  await rehearseInOwnedCluster(scratch, restoreScratch);
} else {
  assert((mode === undefined || mode === '--restore-only') && !scratch, 'Expected optional --restore-only');
  await rehearse(mode === '--restore-only');
}
