import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureConnection } from './connection.mts';

const cli = fileURLToPath(new URL('./restore-exclusions.mts', import.meta.url));
// A regression must fail locally before pg can dial anything, including a Unix socket.
const offline = `data:text/javascript,${encodeURIComponent(`
  import net from 'node:net';
  net.Socket.prototype.connect = function () {
    process.stderr.write('Unexpected fixture connection attempt\\n');
    throw new Error('Offline test');
  };
`)}`;
const placeholder = '0'.repeat(64);

test('the v3 CLI refuses ambiguous host configuration before any connection attempt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-v3-endpoint-test-'));
  const host = encodeURIComponent(join(directory, 'insignia-isolated-pg-synthetic', 'socket'));
  try {
    const bundle = join(directory, 'bundle.json');
    await writeFile(
      bundle,
      JSON.stringify({
        format: 'insignia-privacy-erasure-exclusions-v3',
        data: {},
        sha256: createHash('sha256').update('{}').digest('hex'),
        sourceProof: placeholder,
      }),
      { mode: 0o600 },
    );
    for (const suffix of [`&host=${host}`, `&h%6fst=${host}`, '&port=5433']) {
      for (const [action, address] of [
        ['export', `postgresql://insignia_local:${placeholder}@localhost/insignia_local?host=${host}`],
        ['import', `postgresql:///insignia_recovery_synthetic?host=${host}`],
      ] as const) {
        const result = spawnSync(process.execPath, ['--import', offline, cli, action, bundle], {
          env: {
            PATH: process.env.PATH,
            PGUSER: 'insignia_local',
            PGPASSWORD: placeholder,
            INSIGNIA_FIXTURE_BACKUP_COMPLETED_AT: '2026-12-16T00:00:00Z',
            DATABASE_URL: `${address}${suffix}`,
          },
          encoding: 'utf8',
          timeout: 5000,
        });
        assert.doesNotMatch(result.stderr, /Unexpected fixture connection attempt/);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /restore readiness remains HOLD/);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('fixture validation accepts an owned socket and rejects ambiguous or redirected routes without dialing it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insignia-isolated-pg-'));
  const host = join(root, 'socket');
  const socket = join(host, '.s.PGSQL.5432');
  let connections = 0;
  const server = createServer((connection) => {
    connections++;
    connection.destroy();
  });
  try {
    await mkdir(host, { mode: 0o700 });
    await new Promise<void>((ready, reject) => {
      server.once('error', reject);
      server.listen(socket, ready);
    });
    const recovery = 'insignia_recovery_synthetic';
    const encoded = encodeURIComponent(host);
    const backupAddress = `postgresql:///${recovery}?host=${encoded}`;
    const expected = { host, port: 5432, user: 'insignia_local', password: placeholder, ssl: false };
    const backupEnv = { PGHOST: host, PGPORT: '5432', PGUSER: expected.user, PGPASSWORD: placeholder };
    assert.deepEqual(await fixtureConnection(backupAddress, 'recovery', backupEnv), {
      ...expected,
      database: recovery,
    });
    assert.deepEqual(
      await fixtureConnection(
        `postgresql://insignia_local:${placeholder}@localhost/insignia_local?host=${encoded}`,
        'source',
        {},
      ),
      { ...expected, database: 'insignia_local' },
    );
    for (const [address, environment] of [
      [`${backupAddress}%2C${encoded}`, backupEnv],
      [`${backupAddress}%00`, backupEnv],
      [`${backupAddress}%0A`, backupEnv],
      [`${backupAddress}#`, backupEnv],
      [`${backupAddress}&host=${encoded}`, backupEnv],
      [backupAddress, { ...backupEnv, PGHOST: '/other-synthetic-socket' }],
      [backupAddress, { ...backupEnv, PGPORT: '5433' }],
      [backupAddress, { ...backupEnv, PGHOSTADDR: '0.0.0.0' }],
      [backupAddress, { ...backupEnv, PGSERVICE: 'synthetic-service' }],
    ] as const)
      await assert.rejects(fixtureConnection(address, 'recovery', environment), /private owned.*fixture socket/);
    const aliasRoot = join(root, 'insignia-isolated-pg-alias');
    await mkdir(aliasRoot, { mode: 0o700 });
    const alias = join(aliasRoot, 'socket');
    await symlink(host, alias);
    await assert.rejects(
      fixtureConnection(`postgresql:///${recovery}?host=${encodeURIComponent(alias)}`, 'recovery', {
        ...backupEnv,
        PGHOST: alias,
      }),
      /private owned.*fixture socket/,
    );
    assert.equal(connections, 0);
  } finally {
    if (server.listening) await new Promise<void>((closed) => server.close(() => closed()));
    await rm(root, { recursive: true, force: true });
  }
});
