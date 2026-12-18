/** Opt-in real local-cluster regression; no ambient endpoint is contacted. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// CI sets INSIGNIA_REQUIRE_PG_TOOLS_TEST so that missing tools fail instead of skipping.
const skip =
  !process.env.INSIGNIA_PG_BIN && process.env.INSIGNIA_REQUIRE_PG_TOOLS_TEST !== '1'
    ? 'Set INSIGNIA_PG_BIN to installed PostgreSQL18 tools for actual fixture qualification'
    : false;

/** Endpoints and opt-ins of other fixtures, which the launcher must never pass on. */
const poisoned = {
  DATABASE_URL: 'postgresql://invalid.invalid/not-authorized',
  PGHOST: 'invalid.invalid',
  PGSERVICE: 'not-authorized',
  WEB_RUNTIME_GRANTS_TEST_URL: 'postgresql://invalid.invalid/not-authorized',
  PRIVACY_RESTORE_TEST_URL: 'postgresql://invalid.invalid/not-authorized',
  M5_SCHEMA_TEST_URL: 'postgresql://invalid.invalid/not-authorized',
  M6_RUNTIME_GRANTS: '1',
  M6_INSPECTION_INTEGRATION: '1',
  CREDENTIAL_RECONNECT_TEST: '1',
  M4_PERSISTED_VECTOR_OUTPUT: '/must-not-write-vector.json',
  M5_RECOVERY_EXAMPLE_PATH: '/must-not-write-recovery.json',
  M5_BOOTSTRAP_STRESS_SESSIONS: '1',
  SHOP_ERASURE_REHEARSAL: '1',
  SHOP_ERASURE_RESTORE_REHEARSAL: '1',
  INSIGNIA_SHOP_RESTORE_SCRATCH: '/not-authorized',
};

/** Records what a fixture command receives and which server its DATABASE_URL reaches. */
const probe = `
import { writeFileSync } from 'node:fs';
import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const { rows } = await client.query(
  "SELECT current_user AS owner, current_setting('listen_addresses') AS tcp, current_setting('unix_socket_directories') AS socket",
);
await client.end();
writeFileSync(process.argv[1], JSON.stringify({ env: process.env, server: rows[0] }));
`;

/** Runs the launcher in its own TMPDIR; returns its exit code and the clusters it left behind. */
async function launch(directory: string, command: string[]) {
  const status = await new Promise<number | null>((accept, reject) => {
    const child = spawn(process.execPath, ['scripts/database/isolated.mts', '--', ...command], {
      env: { ...process.env, ...poisoned, TMPDIR: directory },
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: 60_000,
      killSignal: 'SIGTERM',
    });
    child.once('error', reject);
    child.once('exit', accept);
  });
  return { status, left: (await readdir(directory)).filter((name) => name.startsWith('insignia-isolated-pg-')) };
}

test('the isolated launcher hides other endpoints and opt-ins, serves only its private socket and cleans up', {
  skip,
  timeout: 120_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'launcher-'));
  try {
    const report = join(directory, 'probe.json');
    const passed = await launch(directory, [process.execPath, '--input-type=module', '-e', probe, report]);
    assert.deepEqual(passed, { status: 0, left: [] });
    const { env, server } = JSON.parse(await readFile(report, 'utf8'));
    for (const [name, value] of Object.entries(poisoned)) assert.notEqual(env[name], value, name);
    assert.deepEqual(
      Object.keys(poisoned).filter((name) => name in env),
      ['DATABASE_URL', 'PGHOST'],
      'Only the fixture sets an endpoint',
    );
    assert.deepEqual(server, { owner: 'insignia_local', tcp: '', socket: env.PGHOST });
    assert.ok(env.PGHOST.startsWith(join(directory, 'insignia-isolated-pg-')), env.PGHOST);

    const failed = await launch(directory, [process.execPath, '-e', 'process.exit(3)']);
    assert.deepEqual(failed, { status: 1, left: [] }, 'A failed command fails the launcher and is cleaned up too');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
