import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { createPgBossRuntime } from '../dist/runtime.js';
import { queueBoundaryHandoff } from './queue-handoff-fixture.mts';

test('runtime refuses absent schema without installing it', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `m5024_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const queue = createPgBossRuntime({
    webhookHandoff: queueBoundaryHandoff,
    connectionString: process.env.DATABASE_URL,
    schema,
  });
  try {
    await assert.rejects(queue.start());
    assert.equal((await pool.query('select oid from pg_namespace where nspname = $1', [schema])).rowCount, 0);
    assert.equal(queue.durableReady, false);
  } finally {
    await queue.stop();
    await pool.end();
  }
});

test('older and newer schema markers are refused and preserve an existing queued message', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `m5024_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const producer = createPgBossRuntime({
    webhookHandoff: queueBoundaryHandoff,
    connectionString: process.env.DATABASE_URL,
    schema,
  });
  try {
    await installQueue(process.env.DATABASE_URL, schema);
    await producer.start();
    assert.equal(await producer.schemaVersion(), 48);
    const id = randomUUID();
    await producer.ensureWebhookEnqueued(id);
    await producer.stop();
    const before = (await pool.query(`select id,state,data from ${schema}.job where id=$1`, [id])).rows;
    assert.equal(before.length, 1);
    // These are ledger changes on the schema-48 fixture. They do not model schema-49 DDL.
    for (const version of [42, 49, 50]) {
      await pool.query(`update ${schema}.version set version=$1`, [version]);
      const denied = createPgBossRuntime({
        webhookHandoff: queueBoundaryHandoff,
        connectionString: process.env.DATABASE_URL,
        schema,
      });
      try {
        await assert.rejects(
          denied.start(),
          version > 48 ? /pg-boss schema version differs/ : /pg-boss database requires migrations/,
        );
      } finally {
        await denied.stop();
      }
      await assert.rejects(installQueue(process.env.DATABASE_URL, schema), /Unreviewed queue schema upgrade/);
      await assert.rejects(
        installQueue(process.env.DATABASE_URL, schema, 'upgrade-from-43'),
        /Expected queue schema 43/,
      );
      assert.deepEqual((await pool.query(`select id,state,data from ${schema}.job where id=$1`, [id])).rows, before);
      assert.deepEqual((await pool.query(`select version from ${schema}.version`)).rows, [{ version }]);
    }
  } finally {
    await producer.stop();
    await pool.end();
  }
});
