import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { reportPoolClientErrors } from '@insignia/database';
import { createObservability, databasePoolErrorReporter } from '@insignia/observability';
import { Pool } from 'pg';

// #920: Postgres ending a pooled connection (57P01 while it restarts) emits `error` on the pool for an idle client and
// on the client itself while it is checked out. Unhandled, either ends the process; node:test fails this test on it.
test('a pool survives Postgres ending idle, in-transaction and mid-query connections and reconnects', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30_000,
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, 'DATABASE_URL is required for the PostgreSQL pool test');
  const tag = `insignia_pool_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const tagged = new URL(connectionString);
  tagged.searchParams.set('application_name', tag);
  let output = '';
  const { logger } = createObservability({
    stream: new Writable({
      write(chunk, _encoding, callback) {
        output += chunk;
        callback();
      },
    }),
  });
  const events = () =>
    output
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const pool = reportPoolClientErrors(
    new Pool({ connectionString: tagged.href, max: 3 }),
    databasePoolErrorReporter(logger, 'worker-core'),
  );
  const liveClients = new Set<EventEmitter>();
  pool.on('connect', (client) => liveClients.add(client));
  pool.on('remove', (client) => liveClients.delete(client));
  const warnings: string[] = [];
  const recordWarning = (warning: Error) => warnings.push(warning.name);
  process.on('warning', recordWarning);
  const admin = new Pool({ connectionString, max: 1 });
  const terminate = async () =>
    (await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`, [tag]))
      .rowCount;
  const settle = async (count: number) => {
    const deadline = Date.now() + 5000;
    while (events().length < count && Date.now() < deadline) await delay(50);
    // Past the 'end' event that follows each lost connection, which pg reports as a second error.
    await delay(200);
  };
  try {
    // Idle: the pool emits the error.
    await pool.query('SELECT 1');
    assert.equal(await terminate(), 1);
    await settle(1);
    assert.equal((await pool.query<{ ok: number }>('SELECT 1 AS ok')).rows[0]?.ok, 1);

    // Checked out in an open transaction, no query running: the client emits the error.
    const held = await pool.connect();
    await held.query('BEGIN');
    assert.equal(await terminate(), 1);
    await settle(2);
    await assert.rejects(held.query('SELECT 1'));
    held.release(true);

    // Checked out mid-query: the query fails to its caller, then the client reports the closed socket.
    const busy = await pool.connect();
    const sleeping = assert.rejects(busy.query('SELECT pg_sleep(5)'), { code: '57P01' });
    await delay(200);
    assert.equal(await terminate(), 1);
    await sleeping;
    await settle(3);
    busy.release(true);

    // Each lost client is logged once, with no connection detail.
    assert.deepEqual(
      events().map(({ event, databasePool, errorClass, errorCode }) => ({
        event,
        databasePool,
        errorClass,
        errorCode,
      })),
      [
        {
          event: 'database_pool_client_error',
          databasePool: 'worker-core',
          errorClass: 'DatabaseError',
          errorCode: '57P01',
        },
        {
          event: 'database_pool_client_error',
          databasePool: 'worker-core',
          errorClass: 'DatabaseError',
          errorCode: '57P01',
        },
        { event: 'database_pool_client_error', databasePool: 'worker-core', errorClass: 'Error', errorCode: undefined },
      ],
    );
    assert.doesNotMatch(output, new RegExp(`${tag}|postgresql:|socket|terminating`));
    // Work continues on new connections.
    const rows = await Promise.all([1, 2, 3].map((n) => pool.query<{ n: number }>('SELECT $1::int AS n', [n])));
    assert.deepEqual(
      rows.map((result) => result.rows[0]?.n),
      [1, 2, 3],
    );
    // Reusing a client must not add listeners to it.
    for (let checkout = 0; checkout < 50; checkout += 1) (await pool.connect()).release();
    for (let query = 0; query < 50; query += 1) await pool.query('SELECT 1');
    // Node emits process warnings on a later tick.
    await delay(0);
    assert.ok(liveClients.size > 0);
    for (const client of liveClients) assert.ok(client.listenerCount('error') <= 2, 'error listeners accumulate');
    assert.ok(!warnings.includes('MaxListenersExceededWarning'));
  } finally {
    process.off('warning', recordWarning);
    await pool.end();
    await admin.end();
  }
});
