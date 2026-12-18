import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { WEBHOOK_QUEUE } from '../dist/queue-contract.js';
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
    assert.equal(await producer.schemaVersion(), 49);
    const id = randomUUID();
    await producer.ensureWebhookEnqueued(id);
    await producer.stop();
    const before = (await pool.query(`select id,state,data from ${schema}.job where id=$1`, [id])).rows;
    assert.equal(before.length, 1);
    // Change only the version marker on the schema-49 fixture to isolate the version check.
    for (const version of [42, 48, 50]) {
      await pool.query(`update ${schema}.version set version=$1`, [version]);
      const denied = createPgBossRuntime({
        webhookHandoff: queueBoundaryHandoff,
        connectionString: process.env.DATABASE_URL,
        schema,
      });
      try {
        await assert.rejects(
          denied.start(),
          version > 49 ? /pg-boss schema version differs/ : /pg-boss database requires migrations/,
        );
      } finally {
        await denied.stop();
      }
      await assert.rejects(installQueue(process.env.DATABASE_URL, schema), /Unreviewed queue schema upgrade/);
      if (version !== 48) {
        await assert.rejects(
          installQueue(process.env.DATABASE_URL, schema, 'upgrade-from-48'),
          /Expected queue schema 48/,
        );
      }
      assert.deepEqual((await pool.query(`select id,state,data from ${schema}.job where id=$1`, [id])).rows, before);
      assert.deepEqual((await pool.query(`select version from ${schema}.version`)).rows, [{ version }]);
    }
  } finally {
    await producer.stop();
    await pool.end();
  }
});

test('the owner upgrade refuses another owner and any queue set but the two unpaused Insignia queues', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `m5024_${randomUUID().replaceAll('-', '')}`;
  const otherOwner = `queue_owner_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const url = process.env.DATABASE_URL;
  const upgrade = () => installQueue(url, schema, 'upgrade-from-48');
  try {
    await installQueue(url, schema);
    // A schema 48 queue as the upgrade expects it (a fresh install is 49, with the index); each case below
    // breaks one precondition, then restores it.
    await pool.query(`update ${schema}.version set version=48`);
    await pool.query(`drop index ${schema}.job_common_i18`);
    const state = async () =>
      (
        await pool.query(
          `select (select version from ${schema}.version) as version, to_regclass('${schema}.job_common_i18') as index`,
        )
      ).rows[0];
    const unchanged = { version: 48, index: null };

    await pool.query(`create role ${otherOwner} nologin`);
    await pool.query(`alter schema ${schema} owner to ${otherOwner}`);
    await assert.rejects(upgrade(), /Queue schema owner required/);
    await pool.query(`alter schema ${schema} owner to current_user`);
    assert.deepEqual(await state(), unchanged);

    await pool.query(`update ${schema}.queue set paused_on=now() where name=$1`, [WEBHOOK_QUEUE]);
    await assert.rejects(upgrade(), /Unreviewed queue set/);
    await pool.query(`update ${schema}.queue set paused_on=null`);
    assert.deepEqual(await state(), unchanged);

    await pool.query(`select ${schema}.create_queue('extra', '{"policy":"standard"}')`);
    await assert.rejects(upgrade(), /Unreviewed queue set/);
    await pool.query(`delete from ${schema}.queue where name='extra'`);
    assert.deepEqual(await state(), unchanged);

    await pool.query(`update ${schema}.queue set partition=true where name=$1`, [WEBHOOK_QUEUE]);
    await assert.rejects(upgrade(), /Unreviewed queue set/);
    await pool.query(`update ${schema}.queue set partition=false`);
    assert.deepEqual(await state(), unchanged);

    // With every precondition back, the same schema upgrades.
    assert.equal((await upgrade()).version, 49);
  } finally {
    await pool.query(`drop schema if exists ${schema} cascade`);
    await pool.query(`drop role if exists ${otherOwner}`);
    await pool.end();
  }
});
