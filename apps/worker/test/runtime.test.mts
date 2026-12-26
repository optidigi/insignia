import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { isolatedDatabase } from '../../web/test/support/isolated-database.mts';
import { REFRESH_QUEUE, WEBHOOK_QUEUE } from '../dist/runtime.js';

const entry = new URL('../dist/main.js', import.meta.url);
const workerEnvironment = {
  APP_URL: 'https://synthetic.example',
  INSIGNIA_CREDENTIAL_KEY_ID: 'synthetic-k1',
  INSIGNIA_CREDENTIAL_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
  SHOPIFY_CLIENT_ID: 'synthetic-client-id',
  SHOPIFY_CLIENT_SECRET: 'synthetic-client-secret',
};

test('configured worker serves liveness and durable readiness, then closes on SIGTERM', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30_000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the worker startup test');
  const database = await isolatedDatabase('worker_startup');
  t.after(() => database.close());
  await installQueue(database.connectionString);
  const child = spawn(process.execPath, [entry.pathname, '--port=0'], {
    env: {
      ...process.env,
      ...workerEnvironment,
      DATABASE_URL: database.connectionString,
    },
  });
  const exited = new Promise((resolve) => child.once('close', resolve));
  let address: string | undefined;
  let stderr = '';
  child.on('error', (error) => {
    stderr += error.message;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    if (address) return;
    try {
      const value: unknown = JSON.parse(chunk);
      if (value && typeof value === 'object' && 'url' in value && typeof value.url === 'string') address = value.url;
    } catch {}
  });
  try {
    for (let i = 0; i < 100 && !address && child.exitCode === null; i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(address, stderr);
    const response = await fetch(`${address}/live`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'live', durableReady: true });
    assert.equal((await fetch(`${address}/ready`)).status, 200);
    const metrics = await (await fetch(`${address}/metrics`)).text();
    assert.match(metrics, /insignia_/);
  } finally {
    child.kill('SIGTERM');
  }
  const code = await exited;
  assert.equal(code, 0, stderr);
  await assert.rejects(fetch(`${address}/live`));
});

test('SIGTERM stops both consumers while a reconciliation pass can still enqueue its receipt', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30_000,
}, async () => {
  const database = await isolatedDatabase('worker_signal');
  const { connectionString } = database;
  const pool = new Pool({ connectionString, statement_timeout: 5_000 });
  const core = createDurableCore(pool);
  const observer = new PgBoss({ connectionString, migrate: false, schedule: false, supervise: false });
  try {
    await installQueue(connectionString);
    await observer.start();
    const shopId = randomUUID();
    const shopDomain = 'shutdown-test.myshopify.com';
    const shopifyShopId = '12345';
    await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId }));
    const receipt = await core.webhooks.receive({
      shopDomain,
      deliveryId: randomUUID(),
      topic: 'app/uninstalled',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: Number(shopifyShopId), myshopify_domain: shopDomain })),
    });
    // Block the recovery pass just before it can hand the receipt to pg-boss.
    const gate = await pool.connect();
    try {
      await gate.query(`
        CREATE FUNCTION block_uninstall_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(717117);
          RETURN NEW;
        END $$;
        CREATE TRIGGER block_uninstall_recovery BEFORE UPDATE OF queue_recovery_selected_at
          ON shopify_webhook_deliveries FOR EACH ROW EXECUTE FUNCTION block_uninstall_recovery();
        SELECT pg_advisory_lock(717117);
      `);
      const blocking = async () => {
        const { rows } = await gate.query(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = 717117 AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          ) AS waiting
        `);
        return rows[0].waiting === true;
      };
      const fixture = new URL('./reconciliation-shutdown-process.mts', import.meta.url);
      const child = fork(fileURLToPath(fixture), ['--port=0'], {
        env: { ...workerEnvironment, DATABASE_URL: connectionString },
        silent: true,
      });
      const exited = once(child, 'close');
      let stderr = '';
      child.stderr?.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      child.stdout?.resume();
      try {
        const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
        assert.equal(ready, 'ready');
        const deadline = Date.now() + 5_000;
        while (!(await blocking()) && Date.now() < deadline) await delay(25);
        assert.ok(await blocking(), 'reconciliation did not reach the database gate');
        const signalled = once(child, 'message', { signal: AbortSignal.timeout(5_000) });
        assert.ok(child.kill('SIGTERM'));
        const [signal] = await signalled;
        assert.equal(signal, 'SIGTERM received');

        const inboxId = randomUUID();
        assert.equal(await observer.send(WEBHOOK_QUEUE, { inboxId }, { id: inboxId }), inboxId);
        const refreshId = await observer.send(REFRESH_QUEUE, { shopId, installationGeneration: 1 });
        assert.ok(refreshId);
        const jobStates = async () => ({
          webhook: (await observer.findJobs(WEBHOOK_QUEUE, { id: inboxId }))[0]?.state,
          refresh: (await observer.findJobs(REFRESH_QUEUE, { id: refreshId }))[0]?.state,
        });
        // Keep the pass blocked for more than a normal consumer polling interval.
        await delay(3_000);
        assert.ok(await blocking(), 'reconciliation finished before the admission check');
        assert.deepEqual(await jobStates(), { webhook: 'created', refresh: 'created' });

        const [exit] = await Promise.all([
          once(child, 'exit', { signal: AbortSignal.timeout(8_000) }),
          gate.query('SELECT pg_advisory_unlock(717117)'),
        ]);
        assert.deepEqual(exit, [0, null], stderr);
        assert.deepEqual(await jobStates(), { webhook: 'created', refresh: 'created' });
        const [recovered] = await observer.findJobs(WEBHOOK_QUEUE, { id: receipt.id });
        assert.equal(recovered?.state, 'created', 'the draining pass must still be able to hand off its receipt');
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
    } finally {
      await gate.query('SELECT pg_advisory_unlock_all()').finally(() => gate.release());
    }
  } finally {
    try {
      await Promise.all([observer.stop(), core.close()]);
    } finally {
      await database.close();
    }
  }
});
