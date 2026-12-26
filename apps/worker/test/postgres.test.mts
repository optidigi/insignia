import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDurableCore } from '@insignia/database';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { createDurableWorkerHandlers } from '../dist/handlers.js';
import { createPgBossRuntime, REFRESH_QUEUE, WEBHOOK_QUEUE } from '../dist/runtime.js';
import { queueBoundaryHandoff } from './queue-handoff-fixture.mts';

const schema = 'pgboss_m3002_worker';

test('PostgreSQL pg-boss starts, retries, settles and replays after restart', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 45_000,
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString, 'DATABASE_URL is required for the PostgreSQL queue test');
  const inboxId = randomUUID();
  await installQueue(connectionString, schema);
  const boss = new PgBoss({
    connectionString,
    schema,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: true,
    persistQueueStats: false,
    monitorVacuum: false,
    reindex: false,
  });
  const queue = createPgBossRuntime({ boss, webhookHandoff: queueBoundaryHandoff, credentialKeysReady: true });
  let attempts = 0;
  try {
    await queue.start();
    assert.equal(await queue.schemaVersion(), 49);
    assert.deepEqual(await queue.ensureWebhookEnqueued(inboxId), { inboxId, status: 'enqueued' });
    assert.deepEqual(await queue.ensureWebhookEnqueued(inboxId), { inboxId, status: 'already_enqueued' });
    await queue.work({
      async processInbox(id) {
        assert.equal(id, inboxId);
        attempts++;
        if (attempts === 1) throw new Error('synthetic crash');
        return undefined;
      },
      async refreshCredential() {
        throw new Error('unexpected refresh job');
      },
    });
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const [job] = await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
      if (job?.state === 'completed') break;
      await delay(200);
    }
    const [settled] = await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
    assert.equal(settled?.state, 'completed');
    assert.equal(attempts, 2);
  } finally {
    await queue.stop();
  }

  const restartedBoss = new PgBoss({
    connectionString,
    schema,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: false,
  });
  const restarted = createPgBossRuntime({ boss: restartedBoss, webhookHandoff: queueBoundaryHandoff });
  try {
    await restarted.start();
    assert.equal(await restarted.schemaVersion(), 49);
    assert.deepEqual(await restarted.ensureWebhookEnqueued(inboxId), { inboxId, status: 'already_enqueued' });
    const [existing] = await restartedBoss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
    assert.equal(existing?.state, 'completed');
    assert.deepEqual(existing.data, { inboxId });
  } finally {
    await restarted.stop();
  }
});

test('shutdown drains a blocked webhook without taking new refresh work', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30_000,
}, async (t) => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  await installQueue(connectionString, schema);
  const options = { connectionString, schema, webhookHandoff: queueBoundaryHandoff };
  const observer = new PgBoss({ connectionString, schema, migrate: false, schedule: false, supervise: false });
  const producer = createPgBossRuntime({ ...options, boss: observer });
  const worker = createPgBossRuntime({ ...options, credentialKeysReady: true });
  const replacement = createPgBossRuntime({ ...options, credentialKeysReady: true });
  const pool = new Pool({ connectionString, max: 2, statement_timeout: 15_000 });
  const lockOwner = await pool.connect();
  let signalWebhookStarted: () => void = () => {};
  const webhookStarted = new Promise<void>((resolve) => {
    signalWebhookStarted = resolve;
  });
  const inboxId = randomUUID();
  const shopId = randomUUID();
  const lockId = 717116;
  let webhookAttempts = 0;
  let refreshAttemptsWhileStopping = 0;
  let refreshAttemptsAfterRestart = 0;
  let stopping: Promise<void> | undefined;
  let stopped = false;
  const jobState = async (queue: string, id: string) => (await observer.findJobs(queue, { id }))[0]?.state;
  const waitForRefreshState = async (id: string, state: 'retry' | 'completed', ms: number) => {
    const deadline = Date.now() + ms;
    do {
      if ((await jobState(REFRESH_QUEUE, id)) === state) return;
      await delay(50);
    } while (Date.now() < deadline);
  };
  t.after(async () => {
    const closePool = lockOwner.query('SELECT pg_advisory_unlock_all()').finally(() => {
      lockOwner.release();
      return pool.end();
    });
    const shutdown = await Promise.allSettled([
      stopping ?? worker.stop(),
      replacement.stop(),
      producer.stop(),
      closePool,
    ]);
    for (const result of shutdown) if (result.status === 'rejected') throw result.reason;
  });
  await lockOwner.query('SELECT pg_advisory_lock($1)', [lockId]);
  await producer.start();
  await worker.start();
  await producer.ensureWebhookEnqueued(inboxId);
  await worker.work({
    async processInbox() {
      webhookAttempts++;
      signalWebhookStarted();
      await pool.query('SELECT pg_advisory_xact_lock($1)', [lockId]);
    },
    async refreshCredential() {
      refreshAttemptsWhileStopping++;
      return 'contention';
    },
  });
  await Promise.race([
    webhookStarted,
    delay(5_000, undefined, { ref: false }).then(() => assert.fail('Webhook did not start')),
  ]);
  stopping = worker.stop().then(() => {
    stopped = true;
  });
  const refreshId = await producer.enqueueRefresh(shopId, 1);
  // Give the refresh consumer time to pick up a job while the webhook still holds its slot.
  await waitForRefreshState(refreshId, 'retry', 5_000);
  assert.equal(stopped, false, 'shutdown must still be draining the active webhook');
  await lockOwner.query('SELECT pg_advisory_unlock($1)', [lockId]);
  await stopping;
  const stateAfterStop = await jobState(REFRESH_QUEUE, refreshId);

  await replacement.start();
  await replacement.work({
    async processInbox() {
      webhookAttempts++;
    },
    async refreshCredential() {
      refreshAttemptsAfterRestart++;
    },
  });
  await waitForRefreshState(refreshId, 'completed', 10_000);
  const results = {
    webhookState: await jobState(WEBHOOK_QUEUE, inboxId),
    webhookAttempts,
    stateAfterStop,
    refreshState: await jobState(REFRESH_QUEUE, refreshId),
    refreshAttemptsWhileStopping,
    refreshAttemptsAfterRestart,
  };
  t.diagnostic(JSON.stringify(results));
  assert.deepEqual(results, {
    webhookState: 'completed',
    webhookAttempts: 1,
    stateAfterStop: 'created',
    refreshState: 'completed',
    refreshAttemptsWhileStopping: 0,
    refreshAttemptsAfterRestart: 1,
  });
});

test('SIGTERM leaves unfinished webhook and refresh jobs for expiry when failure writes are rejected', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 55_000,
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  const schema = `pgboss_shutdown_${randomUUID().replaceAll('-', '')}`;
  const observer = new PgBoss({ connectionString, schema, migrate: false, schedule: false, supervise: false });
  const producer = createPgBossRuntime({ boss: observer, webhookHandoff: queueBoundaryHandoff });
  const pool = new Pool({ connectionString, statement_timeout: 5_000 });
  try {
    await installQueue(connectionString, schema);
    await pool.query(`
      CREATE FUNCTION ${schema}.reject_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.state IN ('retry', 'failed') THEN
          RAISE EXCEPTION 'synthetic queue failure write rejected';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_failure BEFORE INSERT ON ${schema}.job_common
        FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_failure();
    `);
    await producer.start();
    const inboxId = randomUUID();
    await producer.ensureWebhookEnqueued(inboxId);
    const refreshId = await producer.enqueueRefresh(randomUUID(), 1);
    const jobStates = async () => {
      const [webhook] = await observer.findJobs(WEBHOOK_QUEUE, { id: inboxId });
      const [refresh] = await observer.findJobs(REFRESH_QUEUE, { id: refreshId });
      return { webhook: webhook?.state, refresh: refresh?.state };
    };
    const child = fork(fileURLToPath(new URL('./shutdown-process.mts', import.meta.url)), [schema], {
      env: { ...process.env, DATABASE_URL: connectionString },
    });
    const exited = once(child, 'close');
    try {
      const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
      assert.equal(message, 'both handlers started');
      assert.deepEqual(await jobStates(), { webhook: 'active', refresh: 'active' });
      assert.ok(child.kill('SIGTERM'));
      const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(42_000) });
      assert.deepEqual(await jobStates(), { webhook: 'active', refresh: 'active' });
      assert.deepEqual({ code, signal }, { code: 1, signal: null });
    } finally {
      child.kill('SIGKILL');
      await exited;
    }

    // Move the attempt past its queue expiry so the real supervisor can recover it immediately.
    await pool.query(`
      DROP TRIGGER reject_failure ON ${schema}.job_common;
      UPDATE ${schema}.job_common SET started_on = now() - interval '1 second' * (expire_seconds + 1);
      UPDATE ${schema}.queue SET monitor_on = NULL;
    `);
    await observer.supervise();
    assert.deepEqual(await jobStates(), { webhook: 'retry', refresh: 'retry' });
  } finally {
    try {
      await producer.stop();
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

test('pg-boss retry after quarantine retains pending receipt and active installation', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 45_000,
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  const pool = new Pool({ connectionString });
  const core = createDurableCore(new Pool({ connectionString }), {
    credentialKeys: { currentKeyId: 'synthetic-k1', keys: { 'synthetic-k1': Buffer.alloc(32, 41) } },
  });
  await installQueue(connectionString, schema);
  const boss = new PgBoss({
    connectionString,
    schema,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: true,
    persistQueueStats: false,
    monitorVacuum: false,
    reindex: false,
  });
  const queue = createPgBossRuntime({ boss, webhookHandoff: core.webhooks, credentialKeysReady: true });
  const shopId = randomUUID();
  const domain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
  const shopifyShopId = (BigInt(`0x${createHash('sha256').update(domain).digest('hex').slice(0, 12)}`) + 1n).toString();
  let started = false;
  try {
    await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain: domain, shopifyShopId }));
    const input = {
      shopDomain: domain,
      deliveryId: randomUUID(),
      topic: 'app/uninstalled',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: Number(shopifyShopId), myshopify_domain: domain })),
    };
    const receipt = await core.webhooks.receive(input);
    let providerCalls = 0;
    const actual = createDurableWorkerHandlers(core, {
      async refresh() {
        providerCalls++;
        throw new Error('provider unavailable');
      },
    });
    let attempts = 0;
    await queue.start();
    started = true;
    await queue.ensureWebhookEnqueued(receipt.id);
    await queue.work({
      ...actual,
      async processInbox(id, context) {
        const outcome = await actual.processInbox(id, context);
        attempts++;
        if (attempts === 1) throw new Error('synthetic crash after quarantine transaction');
        return outcome;
      },
    });
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const [job] = await boss.findJobs(WEBHOOK_QUEUE, { id: receipt.id });
      if (job?.state === 'completed') break;
      await delay(200);
    }
    const [job] = await boss.findJobs(WEBHOOK_QUEUE, { id: receipt.id });
    assert.equal(job?.state, 'completed');
    assert.equal(attempts, 2);
    const inbox = await pool.query('select id, state, attempts from inbox_messages where id = $1', [receipt.id]);
    assert.deepEqual(inbox.rows, [{ id: receipt.id, state: 'pending', attempts: 0 }]);
    const generation = await pool.query(
      'select deactivated_at from installation_generations where shop_id = $1 and generation = 1',
      [shopId],
    );
    assert.equal(generation.rows[0]?.deactivated_at, null);
    assert.deepEqual(await core.webhooks.receive(input), {
      kind: 'duplicate',
      id: receipt.id,
      shopId,
      installationGeneration: null,
    });
    const retained = await core.webhooks.getById(receipt.id);
    assert(retained);
    assert.equal(retained.resolution, 'unqualified');
    assert.equal(providerCalls, 0, 'uninstall quarantine must not dispatch provider IO');
  } finally {
    if (started) await queue.stop();
    await core.close();
    await pool.end();
  }
});

test('after dropped pg-boss connections, readiness and fault recovery require schema 49', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30_000,
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  await installQueue(connectionString, schema);
  const tagged = new URL(connectionString);
  tagged.searchParams.set('application_name', 'insignia_queue_fault_test');
  const queue = createPgBossRuntime({
    connectionString: tagged.href,
    schema,
    webhookHandoff: queueBoundaryHandoff,
    credentialKeysReady: true,
  });
  const admin = new Pool({ connectionString, max: 1 });
  let faults = 0;
  queue.onFault(() => faults++);
  try {
    await queue.start();
    await queue.work({
      async processInbox() {
        throw new Error('unexpected webhook job');
      },
      async refreshCredential() {
        throw new Error('unexpected refresh job');
      },
    });
    assert.equal(queue.durableReady, true);
    assert.equal(await queue.checkDurableReady(), true);
    await admin.query(`update ${schema}.version set version=50`);
    assert.equal(await queue.checkDurableReady(), false);
    const deadline = Date.now() + 10_000;
    while (faults === 0 && Date.now() < deadline) {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'insignia_queue_fault_test'`,
      );
      await delay(100);
    }
    assert.ok(faults > 0, 'pg-boss emitted no error for its dropped connections');
    assert.equal(queue.durableReady, false);
    assert.equal(await queue.checkDurableReady(), false);
    // The pool reconnects, and recovery still needs the schema guard to pass.
    assert.equal(await queue.recoverFromFault(), false);
    assert.equal(queue.durableReady, false);
    await admin.query(`update ${schema}.version set version=49`);
    assert.equal(await queue.recoverFromFault(), true);
    assert.equal(queue.durableReady, true);
    assert.equal(await queue.checkDurableReady(), true);
  } finally {
    try {
      await queue.stop();
      await admin.query(`update ${schema}.version set version=49`);
    } finally {
      await admin.end();
    }
  }
});

test('a pg-boss error raised while a probe runs keeps the queue faulted', {
  skip: !process.env.DATABASE_URL && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1',
  timeout: 30_000,
}, async () => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  await installQueue(connectionString, schema);
  const original = PgBoss.prototype.schemaVersion;
  let boss: PgBoss | undefined;
  let errorMidProbe = false;
  PgBoss.prototype.schemaVersion = function (this: PgBoss) {
    boss = this;
    const version = original.call(this);
    if (errorMidProbe) this.emit('error', new Error('synthetic fault during probe'));
    return version;
  };
  const queue = createPgBossRuntime({
    connectionString,
    schema,
    webhookHandoff: queueBoundaryHandoff,
    credentialKeysReady: true,
  });
  try {
    await queue.start();
    await queue.work({
      async processInbox() {
        throw new Error('unexpected webhook job');
      },
      async refreshCredential() {
        throw new Error('unexpected refresh job');
      },
    });
    assert.equal(queue.durableReady, true);
    assert.ok(boss);
    boss.emit('error', new Error('synthetic fault'));
    assert.equal(queue.durableReady, false);
    errorMidProbe = true;
    assert.equal(await queue.recoverFromFault(), false);
    assert.equal(queue.durableReady, false);
    errorMidProbe = false;
    assert.equal(await queue.recoverFromFault(), true);
    assert.equal(queue.durableReady, true);
  } finally {
    PgBoss.prototype.schemaVersion = original;
    await queue.stop();
  }
});
