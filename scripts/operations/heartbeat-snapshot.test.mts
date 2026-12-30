import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectDatabaseSnapshot, createOverdueGrace, readBackupMarker } from './heartbeat-snapshot.mts';

const now = Date.parse('2026-10-18T12:00:00Z');
test('exports only coarse counts under a read-only transaction and validates returned bounds', async () => {
  const commands: string[] = [];
  const db = {
    query: async (sql: string) => {
      commands.push(sql);
      return sql.includes('stalled_count')
        ? { rows: [{ stalled_count: '3', overdue_count: '4', observed_at: new Date(now) }] }
        : { rows: [] };
    },
  };
  assert.deepEqual(await collectDatabaseSnapshot(db, now, 900), {
    processing: { observedAt: now, stalledCount: 3 },
    deletion: { observedAt: now, overdueCount: 4 },
    // Unknown until the monitor may read it.
    shopify: { observedAt: now, unreachableCount: null },
  });
  assert.match(commands[0] ?? '', /READ ONLY/);
  assert.equal(commands.at(-1), 'COMMIT');
  await assert.rejects(
    collectDatabaseSnapshot(
      {
        query: async (sql: string) =>
          sql.includes('stalled_count')
            ? { rows: [{ stalled_count: '-1', overdue_count: '0', observed_at: new Date(now) }] }
            : { rows: [] },
      },
      now,
      900,
    ),
  );
});
test('erased stores that PostHog keeps too long count as overdue once their table exists', async () => {
  for (const exists of [true, false]) {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('stalled_count'))
          return { rows: [{ stalled_count: '0', overdue_count: '4', observed_at: new Date(now) }] };
        if (sql.includes('to_regclass')) return { rows: [{ exists }] };
        if (!sql.includes('analytics_deletions')) return { rows: [] };
        if (!exists) throw new Error('relation does not exist');
        return { rows: [{ late: '2' }] };
      },
    };
    assert.equal((await collectDatabaseSnapshot(db, now, 900)).deletion.overdueCount, exists ? 6 : 4);
  }
});
test('overdue records count only after 15 minutes without a zero', () => {
  const lasting = createOverdueGrace(900_000);
  const at = (seconds: number, overdueCount: number) =>
    lasting({ observedAt: now + seconds * 1000, overdueCount }).overdueCount;
  assert.equal(at(0, 2), 0);
  assert.equal(at(899, 2), 0);
  assert.equal(at(900, 3), 3);
  assert.equal(at(960, 0), 0);
  assert.equal(at(1020, 1), 0);
  assert.equal(at(1919, 1), 0);
  assert.equal(at(1920, 1), 1);
});
test('outbox rows count as overdue but never as stalled, because nothing sends them', async () => {
  let aggregate = '';
  const db = {
    query: async (sql: string) => {
      if (!sql.includes('stalled_count')) return { rows: [] };
      aggregate = sql;
      return { rows: [{ stalled_count: '0', overdue_count: '0', observed_at: new Date(now) }] };
    },
  };
  await collectDatabaseSnapshot(db, now, 900);
  const [stalled = '', overdue = ''] = aggregate.split('stalled AS (')[1]?.split('overdue AS (') ?? [];
  assert.match(stalled, /public\.inbox_messages/);
  assert.doesNotMatch(stalled, /outbox_events/);
  assert.match(overdue, /public\.outbox_events/);
});
test('database failure rolls back; stale/future database clock cannot refresh healthy evidence', async () => {
  const commands: string[] = [];
  await assert.rejects(
    collectDatabaseSnapshot(
      {
        query: async (sql: string) => {
          commands.push(sql);
          if (sql.includes('stalled_count')) throw new Error('database unavailable');
          return { rows: [] };
        },
      },
      now,
      900,
    ),
  );
  assert.equal(commands.at(-1), 'ROLLBACK');
  await assert.rejects(
    collectDatabaseSnapshot(
      {
        query: async (sql: string) =>
          sql.includes('stalled_count')
            ? { rows: [{ stalled_count: '0', overdue_count: '0', observed_at: new Date(now - 120_001) }] }
            : { rows: [] },
      },
      now,
      900,
    ),
  );
});
test('runtime exporter invalidates healthy snapshots on source failures without exposing credentials', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const directory = await mkdtemp(join(tmpdir(), 'heartbeat-runtime-'));
  try {
    const startup = join(directory, 'startup.json');
    const config = join(directory, 'config.json');
    await writeFile(
      startup,
      JSON.stringify({ databaseUrl: 'postgresql://testmonitor:test-only-password@127.0.0.1:1/absent' }),
      { mode: 0o600 },
    );
    await writeFile(
      config,
      JSON.stringify({
        outputDirectory: directory,
        databaseStartupFile: startup,
        backupSource: { kind: 'external-marker', markerFile: join(directory, 'missing') },
        stalledAfterSeconds: 900,
      }),
      { mode: 0o600 },
    );
    await writeFile(join(directory, 'processing.json'), JSON.stringify({ observedAt: now, stalledCount: 0 }));
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['scripts/operations/heartbeat-snapshot.mts'],
      { env: { ...process.env, INSIGNIA_HEARTBEAT_SNAPSHOT_CONFIG: config }, timeout: 10_000 },
    );
    assert.equal(stdout, 'heartbeat_snapshot_incomplete\n');
    assert.equal(stderr, '');
    assert.equal(JSON.parse(await readFile(join(directory, 'processing.json'), 'utf8')).stalledCount, null);
    assert.equal(JSON.parse(await readFile(join(directory, 'deletion.json'), 'utf8')).overdueCount, null);
    assert.equal(JSON.parse(await readFile(join(directory, 'backup.json'), 'utf8')).completedAt, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an owner backup marker proves freshness only when exact, private and not in the future', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'heartbeat-marker-'));
  try {
    const marker = join(directory, 'insignia-backup.json');
    const write = (value: unknown, mode = 0o600) =>
      writeFile(marker, JSON.stringify(value), { mode }).then(() => chmod(marker, mode));
    await write({ version: 1, completedAt: now - 3600_000, target: 'owner-offsite_1' });
    assert.equal(await readBackupMarker(marker, now), now - 3600_000);
    await write({ version: 1, completedAt: now - 30 * 86400_000, target: 'owner-offsite' });
    assert.equal(await readBackupMarker(marker, now), now - 30 * 86400_000);
    for (const bad of [
      { version: 1, completedAt: now + 1, target: 'owner' },
      { version: 2, completedAt: now, target: 'owner' },
      { version: 1, completedAt: String(now), target: 'owner' },
      { version: 1, completedAt: now, target: '' },
      { version: 1, completedAt: now, target: 'has space' },
      { version: 1, completedAt: now, target: 'owner', extra: true },
      { version: 1, completedAt: now },
    ]) {
      await write(bad);
      await assert.rejects(readBackupMarker(marker, now));
    }
    await write({ version: 1, completedAt: now, target: 'owner' }, 0o644);
    await assert.rejects(readBackupMarker(marker, now), /Private bounded file required/);
    await rm(marker);
    await assert.rejects(readBackupMarker(marker, now));
    const real = join(directory, 'real.json');
    await writeFile(real, JSON.stringify({ version: 1, completedAt: now, target: 'owner' }), { mode: 0o600 });
    await symlink(real, marker);
    await assert.rejects(readBackupMarker(marker, now));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('runtime exporter reports the marker, keeps the database counts without it and accepts no other source', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const directory = await mkdtemp(join(tmpdir(), 'heartbeat-marker-runtime-'));
  try {
    const startup = join(directory, 'startup.json');
    const config = join(directory, 'config.json');
    const marker = join(directory, 'insignia-backup.json');
    const completedAt = Date.now() - 60_000;
    await writeFile(marker, JSON.stringify({ version: 1, completedAt, target: 'owner' }), { mode: 0o600 });
    await writeFile(
      startup,
      JSON.stringify({ databaseUrl: 'postgresql://testmonitor:test-only-password@127.0.0.1:1/absent' }),
      { mode: 0o600 },
    );
    const healthyDatabase = join(directory, 'database.mjs');
    await writeFile(
      healthyDatabase,
      `import {createRequire} from 'node:module'; const {Pool}=createRequire(${JSON.stringify(new URL('../../apps/worker/package.json', import.meta.url).pathname)})('pg'); Pool.prototype.connect=async()=>({query:async sql=>({rows:sql.includes('stalled_count')?[{stalled_count:'0',overdue_count:'3',observed_at:new Date()}]:[]}),release(){}});`,
      { mode: 0o600 },
    );
    const run = async (extra: Record<string, unknown>, ...node: string[]) => {
      await writeFile(
        config,
        JSON.stringify({
          outputDirectory: directory,
          databaseStartupFile: startup,
          backupSource: { kind: 'external-marker', markerFile: marker },
          stalledAfterSeconds: 900,
          ...extra,
        }),
        { mode: 0o600 },
      );
      return promisify(execFile)(process.execPath, [...node, 'scripts/operations/heartbeat-snapshot.mts'], {
        env: { ...process.env, INSIGNIA_HEARTBEAT_SNAPSHOT_CONFIG: config },
        timeout: 10_000,
      });
    };
    const { stdout, stderr } = await run({});
    assert.equal(stdout, 'heartbeat_snapshot_incomplete\n');
    assert.equal(stderr, '');
    assert.equal(JSON.parse(await readFile(join(directory, 'backup.json'), 'utf8')).completedAt, completedAt);
    assert.equal(JSON.parse(await readFile(join(directory, 'deletion.json'), 'utf8')).overdueCount, null);
    for (const backupSource of [undefined, { kind: 'store', markerFile: marker }, { kind: 'external-marker' }])
      await assert.rejects(run({ backupSource }));
    assert.equal((await run({}, '--import', healthyDatabase)).stdout, 'heartbeat_snapshot_collected\n');
    await rm(marker);
    assert.equal((await run({}, '--import', healthyDatabase)).stdout, 'heartbeat_snapshot_incomplete\n');
    assert.equal(JSON.parse(await readFile(join(directory, 'backup.json'), 'utf8')).completedAt, null);
    assert.equal(JSON.parse(await readFile(join(directory, 'deletion.json'), 'utf8')).overdueCount, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
