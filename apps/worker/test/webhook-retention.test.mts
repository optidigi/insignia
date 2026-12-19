function required<T>(value: T | null | undefined): T {
  assert(value != null);
  return value;
}
function logRecord(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return Object.fromEntries(Object.entries(value));
}

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDurableCore, type DurableCore, reportPoolClientErrors } from '@insignia/database';
import { createObservability, type Observability } from '@insignia/observability';
import { Pool } from 'pg';
import { type Request as BossRequest, type JobWithMetadata, PgBoss, type SendOptions } from 'pg-boss';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import * as durableHandlers from '../dist/handlers.js';
import { createHeldRowReporter } from '../dist/held-rows.js';
import type { JobContext, PgBossRuntime } from '../dist/runtime.js';
import { createPgBossRuntime, REFRESH_QUEUE, WEBHOOK_QUEUE } from '../dist/runtime.js';

const connectionString = process.env.DATABASE_URL;
const postgres = { skip: !connectionString && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1', timeout: 30_000 };

test('fresh built worker process observes current payload expiry without provider IO', postgres, async () => {
  const f = await fixture();
  try {
    await f.queue.ensureWebhookEnqueued(f.receipt.id);
    await f.pool.query(
      "UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1",
      [f.receipt.id],
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const expired = await f.core.webhooks.eraseExpiredPayloads(100);
    assert(expired.erasedIds.includes(f.receipt.id));
    const child = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('./expired-inbox-process.mts', import.meta.url))],
      {
        env: { ...process.env, DATABASE_URL: f.connectionString, SYNTHETIC_RECEIPT_ID: f.receipt.id },
        timeout: 10000,
      },
    );
    const result: unknown = JSON.parse(child.stdout);
    assert.deepEqual(result, { outcome: 'expired' });
    assert.deepEqual(await f.core.webhooks.cleanupExpiredQueueJobs(100, (id) => f.queue.removeExpiredWebhookJob(id)), [
      f.receipt.id,
    ]);
    assert.equal(await f.boss.getJobById(WEBHOOK_QUEUE, f.receipt.id), null);
  } finally {
    await f.close();
  }
});

async function fixture({ observability }: { observability?: Observability } = {}) {
  assert.ok(connectionString, 'Owned PostgreSQL test DATABASE_URL is required');
  // Each application inbox has exactly its own configured queue namespace.
  // Sharing application rows across independent test queue schemas would make
  // a cleanup-absence assertion refer to the wrong queue owner.
  const admin = new Pool({ connectionString });
  const database = `m5retention_worker_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  await promisify(execFile)(
    `${root}node_modules/.bin/dbmate`,
    ['--no-dump-schema', '--migrations-dir', `${root}packages/database/migrations`, 'up'],
    { cwd: root, env: { ...process.env, DATABASE_URL: url.href }, timeout: 30_000 },
  );
  const pool = new Pool({ connectionString: url.href });
  const core = createDurableCore(new Pool({ connectionString: url.href }));
  const schema = `pgboss_retention_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await installQueue(url.href, schema);
  const boss = new PgBoss({
    connectionString: url.href,
    schema,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: false,
  });
  const queue = createPgBossRuntime({ boss, webhookHandoff: core.webhooks, credentialKeysReady: true, observability });
  await queue.start();
  const receipt = await core.webhooks.receive({
    shopDomain: `m${randomUUID().replaceAll('-', '')}.myshopify.com`,
    deliveryId: randomUUID(),
    topic: 'app/uninstalled',
    apiVersion: '2026-07',
    triggeredAt: new Date(),
    eventId: null,
    name: null,
    rawBody: Buffer.from(JSON.stringify({ id: '123', myshopify_domain: null })),
  });
  return {
    pool,
    core,
    boss,
    queue,
    receipt,
    schema,
    connectionString: url.href,
    async close() {
      await queue.stop();
      await core.close();
      await pool.end();
      await admin.query(`DROP DATABASE ${database}`);
      await admin.end();
    },
  };
}

test('bounded recovery advances past100 settled quarantines after an independent restart', postgres, async () => {
  const f = await fixture();
  let restartedCore: DurableCore | undefined;
  let restartedQueue: PgBossRuntime | undefined;
  try {
    const shopId = randomUUID();
    const shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
    await f.core.transactions.run((tx) => f.core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId: '456' }));
    const delivery = () => ({
      shopDomain,
      deliveryId: randomUUID(),
      topic: 'app/uninstalled',
      apiVersion: '2026-07',
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: '456', myshopify_domain: shopDomain })),
    });
    const older = [];
    for (let index = 0; index < 100; index++) {
      const receipt = await f.core.webhooks.receive(delivery());
      older.push(receipt.id);
      await f.queue.ensureWebhookEnqueued(receipt.id);
    }
    // Real pinned queue claims/completion establish the starting backlog without
    // spending100 polling intervals. Public handlers still quarantine each body.
    const handlers = durableHandlers.createDurableWorkerHandlers(f.core, {
      async refresh() {
        throw new Error('no provider requests');
      },
    });
    const jobs = await f.boss.fetch(WEBHOOK_QUEUE, { batchSize: 100, includeMetadata: true });
    assert.equal(jobs.length, 100);
    for (const job of jobs) {
      assert(job.data && typeof job.data === 'object' && 'inboxId' in job.data && typeof job.data.inboxId === 'string');
      const context: JobContext = { jobId: job.id, attempt: job.retryCount, signal: new AbortController().signal };
      assert.equal(await handlers.processInbox(job.data.inboxId, context), 'deferred');
    }
    await f.boss.complete(WEBHOOK_QUEUE, jobs);
    const before = required(
      await f.pool.query(`SELECT id,state,retry_count FROM ${f.schema}.job WHERE id=ANY($1::uuid[]) ORDER BY id`, [
        older,
      ]),
    ).rows;
    assert.equal(before.length, 100);
    assert.equal(
      before.every((job) => job.state === 'completed' && job.retry_count === 0),
      true,
    );
    const next = delivery();
    const target = await f.core.webhooks.receive(next);
    assert.equal(
      required(await f.core.webhooks.receive(next)).id,
      target.id,
      'duplicate receipt must not create new work',
    );
    assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: target.id }), []);
    await f.queue.stop();
    restartedCore = createDurableCore(new Pool({ connectionString: f.connectionString }));
    const restartedBoss = new PgBoss({
      connectionString: f.connectionString,
      schema: f.schema,
      migrate: false,
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    restartedQueue = createPgBossRuntime({
      boss: restartedBoss,
      webhookHandoff: restartedCore.webhooks,
      credentialKeysReady: true,
    });
    await restartedQueue.start();
    // Persisted fair selection must advance within two bounded100-row cycles.
    // Business pending is retained; neither completed jobs nor ACKs supply authority.
    await durableHandlers.recoverPendingUninstalls(restartedCore, restartedQueue);
    await durableHandlers.recoverPendingUninstalls(restartedCore, restartedQueue);
    const recovered = await restartedBoss.findJobs(WEBHOOK_QUEUE, { id: target.id });
    assert.equal(recovered.length, 1, 'Committed receipt101 must recover despite100 settled quarantines');
    assert.equal(required(recovered[0]).state, 'created');
    assert.equal(required(recovered[0]).retryCount, 0);
    assert.deepEqual(
      required(
        await f.pool.query(`SELECT id,state,retry_count FROM ${f.schema}.job WHERE id=ANY($1::uuid[]) ORDER BY id`, [
          older,
        ]),
      ).rows,
      before,
    );
    assert.equal(required(await restartedCore.tenants.getCurrentAdminInstallation(shopId)).active, true);
    assert.equal(required(await restartedCore.webhooks.getById(target.id)).resolution, 'unqualified');
    assert.equal(required(await restartedCore.webhooks.getById(target.id)).state, 'pending');
    // Confirmed tail jobs are still audited. Deleting this exact associated job
    // cannot recreate its budget or conceal the unresolved obligation.
    await restartedBoss.deleteJob(WEBHOOK_QUEUE, target.id);
    await durableHandlers.recoverPendingUninstalls(restartedCore, restartedQueue);
    assert.deepEqual(await restartedBoss.findJobs(WEBHOOK_QUEUE, { id: target.id }), []);
    assert.equal(required(await restartedCore.webhooks.getById(target.id)).resolution, 'exhausted');
    assert.equal(
      required(await f.pool.query('SELECT last_error_class FROM inbox_messages WHERE id=$1', [target.id])).rows[0]
        .last_error_class,
      'webhook_queue_missing',
    );
  } finally {
    await restartedQueue?.stop();
    await restartedCore?.close();
    await f.close();
  }
});

test('durable transport selection survives unaudited crash and concurrent locked inboxes', postgres, async () => {
  const f = await fixture();
  const selectionName = `recovery-selection-${randomUUID()}`;
  const independent = createDurableCore(
    new Pool({ connectionString: f.connectionString, application_name: selectionName }),
  );
  let waitingSelection: ReturnType<DurableCore['webhooks']['selectUninstallRecoveryIds']> | undefined;
  let resumedQueue: PgBossRuntime | undefined;
  const blocker = await f.pool.connect();
  try {
    const shopDomain = required(await f.core.webhooks.getById(f.receipt.id)).shopDomain;
    const shopId = randomUUID();
    await f.core.transactions.run((tx) => f.core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId: '123' }));
    const ids = [f.receipt.id];
    for (let index = 0; index < 2; index++)
      ids.push(
        required(
          await f.core.webhooks.receive({
            shopDomain,
            deliveryId: randomUUID(),
            topic: 'app/uninstalled',
            apiVersion: '2026-07',
            triggeredAt: new Date(),
            eventId: null,
            name: null,
            rawBody: Buffer.from(JSON.stringify({ id: '123', myshopify_domain: null })),
          }),
        ).id,
      );
    // Tie only trusted fixture collection order; unsigned trigger times do not order selection.
    await f.pool.query(
      "UPDATE inbox_messages SET received_at=statement_timestamp()-interval '1 second' WHERE id=ANY($1::uuid[])",
      [ids],
    );
    const ordered = [...ids].sort();
    const before = required(
      await f.pool.query(
        'SELECT id,payload,purge_after,state,attempts FROM inbox_messages WHERE id=ANY($1::uuid[]) ORDER BY id',
        [ids],
      ),
    ).rows;
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM inbox_messages WHERE id=$1 FOR UPDATE', [ordered[0]]);
    await blocker.query('SELECT inbox_id FROM shopify_webhook_deliveries WHERE inbox_id=$1 FOR UPDATE', [ordered[1]]);
    waitingSelection = independent.webhooks.selectUninstallRecoveryIds(1);
    let waitingOnDelivery = false;
    for (let index = 0; index < 100; index++) {
      const waiting = await f.pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE application_name=$1
        AND wait_event_type='Lock' AND query LIKE 'update "shopify_webhook_deliveries" set "queue_recovery_selected_at"%'`,
        [selectionName],
      );
      if (waiting.rowCount === 1) {
        waitingOnDelivery = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(waitingOnDelivery, true, 'first selector holds inbox before waiting on its delivery');
    assert.deepEqual(
      await f.core.webhooks.selectUninstallRecoveryIds(1),
      [ordered[2]],
      'second selector skips both actually locked inbox rows',
    );
    await blocker.query('COMMIT');
    assert.deepEqual(await waitingSelection, [ordered[1]]);
    // Neither selector audits the queue. Durable timestamps rotate after those
    // exact held-lock intervals; overlapping post-release snapshots may repeat an audit.
    assert.deepEqual(await independent.webhooks.selectUninstallRecoveryIds(1), [ordered[0]]);
    const rotated = await independent.webhooks.selectUninstallRecoveryIds(1);
    assert.equal(rotated.length, 1);
    assert.ok(
      [ordered[1], ordered[2]].includes(rotated[0]),
      'an unaudited selected receipt rotates back after older unchecked rows',
    );
    const newcomer = await f.core.webhooks.receive({
      shopDomain,
      deliveryId: randomUUID(),
      topic: 'app/uninstalled',
      apiVersion: '2026-07',
      triggeredAt: new Date('2099-01-01'),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: '123', myshopify_domain: null })),
    });
    const next = await independent.webhooks.selectUninstallRecoveryIds(1);
    assert.equal(next.length, 1);
    assert.notEqual(next[0], newcomer.id, 'new unselected arrivals cannot starve older selected work');

    assert.deepEqual(
      required(
        await f.pool.query(
          'SELECT id,payload,purge_after,state,attempts FROM inbox_messages WHERE id=ANY($1::uuid[]) ORDER BY id',
          [ids],
        ),
      ).rows,
      before,
    );
    assert.equal(
      required(await f.pool.query(`SELECT count(*)::int n FROM ${f.schema}.job WHERE id=ANY($1::uuid[])`, [ids]))
        .rows[0].n,
      0,
      'selection alone grants no send',
    );
    assert.equal(
      required(
        await f.pool.query(
          `SELECT count(*)::int n FROM shopify_webhook_deliveries WHERE inbox_id=ANY($1::uuid[]) AND queue_handoff_state='unconfirmed' AND queue_recovery_selected_at IS NOT NULL`,
          [ids],
        ),
      ).rows[0].n,
      3,
    );
    // Actual stopped transport rejects every audit. Selection commits without
    // a fabricated ACK, inbox success or a consumed first-send reservation.
    await f.queue.stop();
    assert.equal(await durableHandlers.recoverPendingUninstalls(f.core, f.queue), 0);
    const all = [...ids, newcomer.id];
    assert.equal(
      required(
        await f.pool.query(
          `SELECT count(*)::int n FROM shopify_webhook_deliveries WHERE inbox_id=ANY($1::uuid[]) AND queue_handoff_state='unconfirmed' AND queue_recovery_selected_at IS NOT NULL`,
          [all],
        ),
      ).rows[0].n,
      4,
    );
    assert.equal(
      required(await f.pool.query(`SELECT count(*)::int n FROM ${f.schema}.job WHERE id=ANY($1::uuid[])`, [all]))
        .rows[0].n,
      0,
    );
    const resumedBoss = new PgBoss({
      connectionString: f.connectionString,
      schema: f.schema,
      migrate: false,
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    resumedQueue = createPgBossRuntime({
      boss: resumedBoss,
      webhookHandoff: independent.webhooks,
      credentialKeysReady: true,
    });
    await resumedQueue.start();
    assert.equal(await durableHandlers.recoverPendingUninstalls(independent, resumedQueue), 4);
    assert.equal(
      required(
        await f.pool.query(
          `SELECT count(*)::int n FROM ${f.schema}.job WHERE id=ANY($1::uuid[]) AND state='created' AND retry_count=0`,
          [all],
        ),
      ).rows[0].n,
      4,
    );
    assert.deepEqual(
      required(
        await f.pool.query(
          'SELECT id,payload,purge_after,state,attempts FROM inbox_messages WHERE id=ANY($1::uuid[]) ORDER BY id',
          [ids],
        ),
      ).rows,
      before,
    );
    assert.equal(required(await f.core.tenants.getCurrentAdminInstallation(shopId)).active, true);
  } finally {
    await blocker.query('ROLLBACK');
    await waitingSelection?.catch(() => {});
    blocker.release();
    await resumedQueue?.stop();
    await independent.close();
    await f.close();
  }
});

test(
  'overdue uninstall blockers alert by safe category through the real public logger only while unresolved',
  postgres,
  async () => {
    let output = '';
    const observability = createObservability({
      stream: new Writable({
        write(chunk, _encoding, callback) {
          output += chunk;
          callback();
        },
      }),
    });
    const f = await fixture({ observability });
    try {
      const shopId = randomUUID();
      const shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
      await f.core.transactions.run((tx) =>
        f.core.tenants.createShop(tx, { shopId, shopDomain, shopifyShopId: '456' }),
      );
      const rawBody = Buffer.from(
        JSON.stringify({
          id: '456',
          myshopify_domain: shopDomain,
          customer: { id: '789' },
          orders_to_redact: ['123'],
        }),
      );
      const receipt = await f.core.webhooks.receive({
        shopDomain,
        deliveryId: randomUUID(),
        topic: 'app/uninstalled',
        apiVersion: '2026-07',
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody,
      });
      assert.equal(await f.core.webhooks.processUninstall(receipt.id), 'unqualified');
      await f.pool.query(
        `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1`,
        [receipt.id],
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      const result = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
      assert.ok(result.erasedIds.includes(receipt.id));
      assert.deepEqual(result.unresolvedExpiredIds, [receipt.id]);
      const alerts = output
        .trim()
        .split('\n')
        .map(logRecord)
        .filter((record) => record.level === 50);
      // One class per unresolved receipt: the generic uninstall class duplicated this count.
      assert.deepEqual(
        alerts.map((record) => [record.errorClass, record.count]),
        [['TransientPayloadExpiredUnresolved', 1]],
      );
      const [alert] = alerts;
      assert.ok(alert);
      assert.deepEqual(Object.keys(alert).sort(), ['count', 'errorClass', 'event', 'level', 'time']);
      const serialized = JSON.stringify(alert);
      for (const privateValue of [shopId, shopDomain, receipt.id, 'orders_to_redact', 'customer'])
        assert.equal(serialized.includes(privateValue), false);
      assert.deepEqual(
        required(await f.pool.query('SELECT payload FROM inbox_messages WHERE id=$1', [receipt.id])).rows[0].payload,
        Buffer.alloc(0),
      );
    } finally {
      await f.close();
    }
  },
);

// Processed receipts keep their immutable obligation facts (#488 counts every one), but their payload
// retention already happened: nothing is blocked, and an error line repeated hourly forever only hides
// real failures. Only unresolved receipts alert; a class whose last receipt resolves clears at info.
for (const [category, errorClass] of [
  ['app/uninstalled', 'TransientPayloadExpiredUnresolved'],
  ['shop/redact', 'PrivacyRetentionBlocked'],
  ['unknown', 'UnknownPayloadRetentionBlocked'],
] as const) {
  test(
    `a processed erased ${category} receipt raises no retention error; a pending one does until it resolves`,
    postgres,
    async () => {
      let output = '';
      const observability = createObservability({
        stream: new Writable({
          write(chunk, _encoding, callback) {
            output += chunk;
            callback();
          },
        }),
      });
      const f = await fixture({ observability });
      try {
        const overdue = async () => {
          let id: string;
          if (category === 'unknown') {
            // Routing lost without a recorded topic, as in the database suite's unindexed receipt.
            id = randomUUID();
            const payload = Buffer.from('synthetic unknown payload');
            await f.pool.query(
              `INSERT INTO inbox_messages(id,source,payload,payload_sha256,received_at,retention_class,purge_after)
            VALUES($1,'shopify',$2,$3,clock_timestamp(),'shopify-webhook',clock_timestamp()+interval '1 hour')`,
              [id, payload, createHash('sha256').update(payload).digest('hex')],
            );
          } else {
            id = (
              await f.core.webhooks.receive({
                shopDomain: `m${randomUUID().replaceAll('-', '')}.myshopify.com`,
                deliveryId: randomUUID(),
                topic: category,
                apiVersion: '2026-07',
                triggeredAt: new Date(),
                eventId: null,
                name: null,
                rawBody: Buffer.from(
                  JSON.stringify(category === 'shop/redact' ? { shop_id: 456 } : { id: '456', myshopify_domain: null }),
                ),
              })
            ).id;
          }
          await f.pool.query(
            `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1`,
            [id],
          );
          return id;
        };
        const held = createHeldRowReporter();
        const pass = async () => {
          output = '';
          await new Promise((resolve) => setTimeout(resolve, 40));
          await durableHandlers.maintainWebhookRetention(f.core, f.queue, held);
          return output
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(logRecord)
            .filter((record) => String(record.event).startsWith('queue_job_reject'))
            .map((record) => [record.level, record.event, record.errorClass, record.count]);
        };
        const processed = await overdue();
        // Synthetic completion before byte expiry; the facts row is still written and still counted.
        await f.pool.query("UPDATE inbox_messages SET state='processed' WHERE id=$1", [processed]);
        assert.deepEqual(await pass(), []);
        assert.equal(
          required(
            await f.pool.query('SELECT count(*)::int AS count FROM webhook_obligation_facts WHERE inbox_id=$1', [
              processed,
            ]),
          ).rows[0].count,
          1,
        );
        const pending = await overdue();
        assert.deepEqual(await pass(), [[50, 'queue_job_rejected', errorClass, 1]]);
        await f.pool.query("UPDATE inbox_messages SET state='processed' WHERE id=$1", [pending]);
        assert.deepEqual(await pass(), [[30, 'queue_job_rejection_cleared', errorClass, undefined]]);
        assert.deepEqual(await pass(), []);
      } finally {
        await f.close();
      }
    },
  );
}

test(
  'real PostgreSQL unsupported receipt blockers stay bounded and alert without losing economic sole facts',
  postgres,
  async () => {
    let output = '';
    const observability = createObservability({
      stream: new Writable({
        write(chunk, _encoding, callback) {
          output += chunk;
          callback();
        },
      }),
    });
    const f = await fixture({ observability });
    try {
      const unsupportedIds = [];
      for (let index = 0; index < 101; index++) {
        const receipt = await f.core.webhooks.receive({
          shopDomain: 'synthetic-orders.myshopify.com',
          topic: 'orders/paid',
          deliveryId: randomUUID(),
          apiVersion: '2026-07',
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(JSON.stringify({ id: String(index + 1), currency: 'EUR', total_price: '12.34' })),
        });
        unsupportedIds.push(receipt.id);
      }
      await f.queue.ensureWebhookEnqueued(f.receipt.id);
      await f.pool.query(
        `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=ANY($1::uuid[])`,
        [[...unsupportedIds, f.receipt.id]],
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      const before = required(
        await f.pool.query('SELECT id,payload,purge_after FROM inbox_messages WHERE id=ANY($1::uuid[]) ORDER BY id', [
          unsupportedIds,
        ]),
      ).rows;
      const result = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
      assert.ok(result.erasedIds.length > 0);
      assert.deepEqual(result.blockedUninstallIds, [f.receipt.id]);
      assert.equal(result.blockedUnsupportedIds.length, 99);
      assert.deepEqual(result.blockedPrivacyIds, []);
      assert.deepEqual(result.blockedUnknownIds, []);
      assert.deepEqual(
        required(
          await f.pool.query('SELECT id,payload,purge_after FROM inbox_messages WHERE id=ANY($1::uuid[]) ORDER BY id', [
            unsupportedIds,
          ]),
        ).rows,
        before.map((row) => ({ ...row, payload: result.erasedIds.includes(row.id) ? Buffer.alloc(0) : row.payload })),
      );
      assert.equal(
        required(
          await f.pool.query(
            `SELECT count(*)::int AS count FROM inbox_messages WHERE id=ANY($1::uuid[])
      AND state='pending' AND purge_after<clock_timestamp()`,
            [unsupportedIds],
          ),
        ).rows[0].count,
        101,
      );
      const records = output.trim().split('\n').map(logRecord);
      const alert = records.find((record) => record.errorClass === 'UnsupportedPayloadRetentionBlocked');
      assert.ok(alert);
      assert.equal(alert.count, 99);
      // A second bounded erasure pass records the remaining obligations. The
      // diagnostic sample stays at 100, but the worker must alert all 101.
      const later = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
      assert.equal(later.blockedUnsupportedIds.length, 100);
      assert.equal(later.blockedUnsupportedCount, 101);
      const laterAlerts = output
        .trim()
        .split('\n')
        .map(logRecord)
        .filter((record) => record.errorClass === 'UnsupportedPayloadRetentionBlocked');
      assert.equal(required(laterAlerts.at(-1)).count, 101);
      assert.deepEqual(Object.keys(alert).sort(), ['count', 'errorClass', 'event', 'level', 'time']);
      assert.doesNotMatch(JSON.stringify(alert), /synthetic-orders|total_price|currency|inboxId|shopId/);
    } finally {
      await f.close();
    }
  },
);

test(
  'real PostgreSQL expired failed order deliveries stop alerting once their order, paid fact and later observation are recorded (#488)',
  postgres,
  async () => {
    let output = '';
    const observability = createObservability({
      stream: new Writable({
        write(chunk, _encoding, callback) {
          output += chunk;
          callback();
        },
      }),
    });
    const f = await fixture({ observability });
    const alerts = () =>
      output
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(logRecord)
        .filter((record) => record.errorClass === 'UnsupportedPayloadRetentionBlocked');
    try {
      const shopDomain = `m${randomUUID().replaceAll('-', '')}.myshopify.com`;
      await f.core.transactions.run((tx) =>
        f.core.tenants.createShop(tx, {
          shopId: randomUUID(),
          shopDomain,
          shopifyShopId: '123',
          externalInstallationId: 'gid://shopify/AppInstallation/111',
        }),
      );
      // The 7 Nov shape: three order topics for one order, each failed after
      // five attempts, then its bytes erased at the 7-day retention.
      const ids: string[] = [];
      for (const topic of ['orders/updated', 'orders/paid', 'orders/create']) {
        const receipt = await f.core.webhooks.receive({
          shopDomain,
          topic,
          deliveryId: randomUUID(),
          apiVersion: '2026-07',
          triggeredAt: new Date(),
          eventId: null,
          name: null,
          rawBody: Buffer.from(JSON.stringify({ id: '7570906415387' })),
        });
        ids.push(receipt.id);
      }
      await f.pool.query(
        `UPDATE inbox_messages SET state='failed',attempts=5,last_error_class='PURCHASE_RECONCILIATION_UNAVAILABLE',
          purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=ANY($1::uuid[])`,
        [ids],
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Before discovery covers them they are real unresolved obligations.
      const uncovered = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
      assert.deepEqual(uncovered.erasedIds.filter((id) => ids.includes(id)).sort(), [...ids].sort());
      assert.equal(uncovered.blockedUnsupportedCount, 3);
      assert.equal(required(alerts().at(-1)).count, 3);
      assert.equal(required(alerts().at(-1)).level, 50);
      // A discovery watermark past them is no evidence: they stay open.
      await f.pool.query(
        `INSERT INTO purchase_reconciliation_cursors(shop_id,installation_generation,watermark)
         SELECT shop_id,installation_generation,max(received_at)+interval '90 minutes' FROM inbox_messages
         WHERE id=ANY($1::uuid[]) GROUP BY shop_id,installation_generation`,
        [ids],
      );
      const stillOpen = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
      assert.equal(stillOpen.blockedUnsupportedCount, 3);
      assert.equal(required(alerts().at(-1)).level, 50);
      // As on rewrite-dev: discovery recorded #1005 (created 2 s before the
      // deliveries), its paid fact and one observation about 90 minutes later.
      const purchaseId = randomUUID();
      await f.pool.query(
        `INSERT INTO purchase_orders(purchase_id,shop_id,installation_generation,order_id,order_created_at,currency,original_total_minor)
         SELECT $2,shop_id,installation_generation,'gid://shopify/Order/7570906415387',min(received_at)-interval '2 seconds','USD',2050
         FROM inbox_messages WHERE id=ANY($1::uuid[]) GROUP BY shop_id,installation_generation`,
        [ids, purchaseId],
      );
      await f.pool.query(
        `INSERT INTO purchase_paid_facts(purchase_id,shop_id,installation_generation,occurred_at)
         SELECT purchase_id,shop_id,installation_generation,order_created_at FROM purchase_orders WHERE purchase_id=$1`,
        [purchaseId],
      );
      await f.pool.query(
        `INSERT INTO purchase_observations(observation_id,shop_id,installation_generation,purchase_id,source_updated_at,observed_at,digest,financial_status)
         SELECT $2,shop_id,installation_generation,purchase_id,order_created_at,order_created_at+interval '90 minutes',$3,'PAID'
         FROM purchase_orders WHERE purchase_id=$1`,
        [purchaseId, randomUUID(), 'a'.repeat(64)],
      );
      const alertsBefore = alerts().length;
      for (let pass = 0; pass < 3; pass++) {
        const result = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
        assert.equal(result.blockedUnsupportedCount, 0);
        assert.deepEqual(result.blockedUnsupportedIds, []);
      }
      assert.equal(alerts().length, alertsBefore);
      assert.deepEqual(
        required(
          await f.pool.query(
            `SELECT DISTINCT state,attempts,last_error_class,erasure_state FROM inbox_messages WHERE id=ANY($1::uuid[])`,
            [ids],
          ),
        ).rows,
        [
          {
            state: 'failed',
            attempts: 5,
            last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
            erasure_state: 'erased',
          },
        ],
      );
    } finally {
      await f.close();
    }
  },
);

test('a lost ACK never gives a failed job a second retry budget', postgres, async () => {
  const f = await fixture();
  try {
    const send = f.boss.send.bind(f.boss);
    let sends = 0;
    f.boss.send = async (input: BossRequest | string, data?: object | null, options?: SendOptions) => {
      sends++;
      if (typeof input === 'string') await send(input, data, options);
      else await send(input);
      throw new Error('synthetic lost ACK after external send');
    };
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /lost ACK/);
    await exhaustJob(f, f.receipt.id);
    const failed = await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id });
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /exhausted/);
    assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), failed);
    // The receipt stays failed without the job too.
    await f.boss.deleteJob(WEBHOOK_QUEUE, f.receipt.id);
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /exhausted/);
    assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), []);
    assert.equal(sends, 1);
    assert.deepEqual(await handoffState(f, f.receipt.id), {
      queue_handoff_state: 'exhausted',
      state: 'failed',
      last_error_class: 'webhook_queue_exhausted',
    });
  } finally {
    await f.close();
  }
});

/** Every queue attempt of the only queued job fails. */
async function exhaustJob(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  for (let attempt = 0; attempt <= 5; attempt++) {
    const [job] = await f.boss.fetch(WEBHOOK_QUEUE, { batchSize: 1, includeMetadata: true });
    assert(job);
    assert.equal(job.id, id);
    await f.boss.fail(WEBHOOK_QUEUE, { id, retryCount: job.retryCount }, { errorClass: 'Synthetic' });
    if (attempt < 5) await f.boss.update(WEBHOOK_QUEUE, undefined, { id, startAfter: new Date(0) });
  }
  assert.equal(required((await f.boss.findJobs(WEBHOOK_QUEUE, { id }))[0]).state, 'failed');
}

async function handoffState(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const { rows } = await f.pool.query(
    `SELECT delivery.queue_handoff_state,inbox.state,inbox.last_error_class
    FROM shopify_webhook_deliveries delivery JOIN inbox_messages inbox ON inbox.id=delivery.inbox_id WHERE inbox.id=$1`,
    [id],
  );
  return rows[0];
}

/** The queue runs each receipt exactly once, and another delivery afterwards adds nothing. */
async function assertRunsOnce(f: Awaited<ReturnType<typeof fixture>>, ids: string[]) {
  const jobs = await f.boss.fetch(WEBHOOK_QUEUE, { batchSize: 100 });
  assert.deepEqual(jobs.map((job) => job.id).sort(), [...ids].sort());
  await f.boss.complete(
    WEBHOOK_QUEUE,
    jobs.map((job) => job.id),
  );
  for (const id of ids) assert.equal((await f.queue.ensureWebhookEnqueued(id)).status, 'already_enqueued');
  assert.deepEqual(await f.boss.fetch(WEBHOOK_QUEUE, { batchSize: 100 }), []);
}

/** Polls PostgreSQL until a session of `application` waits as given, or `settled` reports an earlier end. */
async function waitsOn(pool: Pool, application: string, event: string, settled = () => false) {
  for (let index = 0; index < 250 && !settled(); index++) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND wait_event=$2`,
      [application, event],
    );
    if (rowCount) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function named(connectionString: string, application: string) {
  const url = new URL(connectionString);
  url.searchParams.set('application_name', application);
  return url.href;
}

for (const [interruption, lockMode, dropped] of [
  ['a crash before the send', 'ACCESS EXCLUSIVE', ['interrupted-core', 'interrupted-queue']],
  ['a connection dropped during the send', 'SHARE', ['interrupted-queue']],
] as const) {
  test(`${interruption} leaves the webhook of every topic to the next delivery`, postgres, async () => {
    const f = await fixture();
    const core = createDurableCore(
      reportPoolClientErrors(new Pool({ connectionString: named(f.connectionString, 'interrupted-core') }), () => {}),
    );
    const queue = createPgBossRuntime({
      connectionString: named(f.connectionString, 'interrupted-queue'),
      schema: f.schema,
      webhookHandoff: core.webhooks,
    });
    const blocker = await f.pool.connect();
    try {
      await queue.start();
      const ids = [f.receipt.id];
      const { shopDomain } = required(await f.core.webhooks.getById(f.receipt.id));
      for (const topic of ['orders/create', 'refunds/create', 'customers/redact', 'shop/redact', 'products/delete'])
        ids.push(
          (
            await f.core.webhooks.receive({
              shopDomain,
              deliveryId: randomUUID(),
              topic,
              apiVersion: '2026-07',
              triggeredAt: new Date(),
              eventId: null,
              name: null,
              rawBody: Buffer.from('{"id":1}'),
            })
          ).id,
        );
      for (const id of ids) {
        await blocker.query('BEGIN');
        await blocker.query(`LOCK TABLE ${f.schema}.job_common IN ${lockMode} MODE`);
        const interrupted = assert.rejects(queue.ensureWebhookEnqueued(id));
        assert.equal(await waitsOn(f.pool, 'interrupted-queue', 'relation'), true);
        await f.pool.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=ANY($1::text[])',
          [dropped],
        );
        await interrupted;
        await blocker.query('ROLLBACK');
        assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id }), []);
        assert.equal((await f.queue.ensureWebhookEnqueued(id)).status, 'enqueued');
      }
      await assertRunsOnce(f, ids);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await queue.stop();
      await core.close();
      await f.close();
    }
  });
}

test('a redelivery during a send that timed out but still commits shares its job', postgres, async () => {
  const f = await fixture();
  const queue = createPgBossRuntime({
    connectionString: named(f.connectionString, 'timed-out'),
    schema: f.schema,
    webhookHandoff: f.core.webhooks,
    timeouts: { connectionTimeoutMillis: 1000, statement_timeout: 20_000, query_timeout: 500 },
  });
  const redelivering = createPgBossRuntime({
    connectionString: named(f.connectionString, 'redelivering'),
    schema: f.schema,
    webhookHandoff: f.core.webhooks,
  });
  const blocker = await f.pool.connect();
  try {
    await queue.start();
    await redelivering.start();
    // Holds the first insert open after it wrote its row and before it commits.
    await f.pool.query(`CREATE FUNCTION hold_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(1095); RETURN NULL; END $$;
      CREATE TRIGGER hold_insert AFTER INSERT ON ${f.schema}.job_common FOR EACH ROW EXECUTE FUNCTION hold_insert()`);
    await blocker.query('SELECT pg_advisory_lock(1095)');
    await assert.rejects(queue.ensureWebhookEnqueued(f.receipt.id), /timeout/i);
    assert.equal(await waitsOn(f.pool, 'timed-out', 'advisory'), true);
    let settled = false;
    const redelivery = redelivering.ensureWebhookEnqueued(f.receipt.id).finally(() => {
      settled = true;
    });
    redelivery.catch(() => {});
    const overlapped = await waitsOn(f.pool, 'redelivering', 'transactionid', () => settled);
    await blocker.query('SELECT pg_advisory_unlock(1095)');
    assert.equal((await redelivery).status, 'already_enqueued');
    assert.equal(overlapped, true);
    await assertRunsOnce(f, [f.receipt.id]);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock_all()');
    blocker.release();
    await queue.stop();
    await redelivering.stop();
    await f.close();
  }
});

test('a duplicate delivery between two transactions of the first one loses nothing', postgres, async () => {
  const f = await fixture();
  // Pauses the first delivery right after its first commit, where a duplicate can overtake it.
  let reachCommit = () => {};
  let resume = () => {};
  const committed = new Promise<void>((resolve) => {
    reachCommit = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const pool = new Pool({ connectionString: f.connectionString, max: 1 });
  pool.on('connect', (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    Object.assign(client, {
      async query(...args: unknown[]) {
        const result = await query(...args);
        if (args[0] === 'commit') {
          reachCommit();
          await resumed;
        }
        return result;
      },
    });
  });
  const core = createDurableCore(pool);
  const queue = createPgBossRuntime({
    connectionString: f.connectionString,
    schema: f.schema,
    webhookHandoff: core.webhooks,
  });
  try {
    await queue.start();
    const first = queue.ensureWebhookEnqueued(f.receipt.id);
    first.catch(() => {});
    await committed;
    const [duplicate] = await Promise.allSettled([f.queue.ensureWebhookEnqueued(f.receipt.id)]);
    resume();
    const [original] = await Promise.allSettled([first]);
    assert.deepEqual([original?.status, duplicate?.status], ['fulfilled', 'fulfilled']);
    await assertRunsOnce(f, [f.receipt.id]);
  } finally {
    resume();
    await queue.stop();
    await core.close();
    await f.close();
  }
});

test('a send reserved by an older release is sent by the next delivery', postgres, async () => {
  const f = await fixture();
  try {
    await f.pool.query(`UPDATE shopify_webhook_deliveries SET queue_handoff_state='unknown' WHERE inbox_id=$1`, [
      f.receipt.id,
    ]);
    assert.equal((await f.queue.ensureWebhookEnqueued(f.receipt.id)).status, 'enqueued');
    await assertRunsOnce(f, [f.receipt.id]);
  } finally {
    await f.close();
  }
});

test('a finished job outlasts the payload, so an unacknowledged send never runs again', postgres, async () => {
  const f = await fixture();
  try {
    const send = f.boss.send.bind(f.boss);
    f.boss.send = async (input: BossRequest | string, data?: object | null, options?: SendOptions) => {
      if (typeof input === 'string') await send(input, data, options);
      else await send(input);
      throw new Error('synthetic lost ACK');
    };
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /lost ACK/);
    f.boss.send = send;
    const [job] = await f.boss.fetch(WEBHOOK_QUEUE);
    await f.boss.complete(WEBHOOK_QUEUE, required(job).id);
    const age = async (interval: string) => {
      // The collection time is immutable to ordinary sessions.
      await f.pool.query(`BEGIN; SET LOCAL session_replication_role=replica;
        UPDATE inbox_messages SET received_at=received_at-interval '${interval}',
          collected_at=collected_at-interval '${interval}',purge_after=purge_after-interval '${interval}'
        WHERE id='${f.receipt.id}'; COMMIT`);
      await f.pool.query(
        `UPDATE ${f.schema}.job SET created_on=created_on-$2::interval,started_on=started_on-$2::interval,
        completed_on=completed_on-$2::interval,keep_until=keep_until-$2::interval WHERE id=$1`,
        [f.receipt.id, interval],
      );
      await f.pool.query(`UPDATE ${f.schema}.queue SET maintain_on=NULL`);
      await f.boss.supervise(WEBHOOK_QUEUE);
    };
    await age('6 days 23 hours 59 minutes');
    assert.equal((await f.queue.ensureWebhookEnqueued(f.receipt.id)).status, 'already_enqueued');
    await age('2 minutes');
    assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), []);
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /expired/);
    assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), []);
  } finally {
    await f.close();
  }
});

test(
  'real pg-boss lost ACK recovers the existing singleton without discarding it or sending again',
  postgres,
  async () => {
    const f = await fixture();
    try {
      const domain = required(await f.core.webhooks.getById(f.receipt.id)).shopDomain;
      await f.core.transactions.run((tx) =>
        f.core.tenants.createShop(tx, {
          shopId: randomUUID(),
          shopDomain: domain,
          shopifyShopId: '123',
        }),
      );
      const send = f.boss.send.bind(f.boss);
      let sends = 0;
      f.boss.send = async (input: BossRequest | string, data?: object | null, options?: SendOptions) => {
        sends++;
        if (typeof input === 'string') await send(input, data, options);
        else await send(input);
        throw new Error('synthetic lost ACK');
      };
      await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /lost ACK/);
      assert.equal(
        required(
          await f.pool.query('SELECT queue_handoff_state FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
            f.receipt.id,
          ]),
        ).rows[0].queue_handoff_state,
        'unconfirmed',
      );
      f.boss.send = async (input: BossRequest | string, data?: object | null, options?: SendOptions) => {
        sends++;
        return typeof input === 'string' ? send(input, data, options) : send(input);
      };
      assert.equal(await durableHandlers.recoverPendingUninstalls(f.core, f.queue), 1);
      assert.deepEqual(await f.queue.ensureWebhookEnqueued(f.receipt.id), {
        inboxId: f.receipt.id,
        status: 'already_enqueued',
      });
      assert.equal(sends, 1);
      assert.equal(
        required(
          await f.pool.query('SELECT queue_handoff_state FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
            f.receipt.id,
          ]),
        ).rows[0].queue_handoff_state,
        'confirmed',
      );
    } finally {
      await f.close();
    }
  },
);

for (const [stalled, lockMode] of [
  ['lookup', 'ACCESS EXCLUSIVE'],
  ['send', 'SHARE'],
] as const) {
  test(
    `a queue ${stalled} that stalls ends within its limit, releases the application connection and is recovered`,
    postgres,
    async () => {
      const f = await fixture();
      const corePool = new Pool({ connectionString: f.connectionString, max: 1 });
      const core = createDurableCore(corePool);
      const queue = createPgBossRuntime({
        connectionString: f.connectionString,
        schema: f.schema,
        webhookHandoff: core.webhooks,
        timeouts: { connectionTimeoutMillis: 1000, statement_timeout: 500, query_timeout: 1000 },
      });
      const blocker = await f.pool.connect();
      try {
        await queue.start();
        await blocker.query('BEGIN');
        await blocker.query(`LOCK TABLE ${f.schema}.job_common IN ${lockMode} MODE`);
        let outcome: unknown = 'still holding the application connection';
        const handoff = queue.ensureWebhookEnqueued(f.receipt.id).then(
          () => {
            outcome = 'acknowledged';
          },
          (error: unknown) => {
            outcome = error;
          },
        );
        await Promise.race([handoff, new Promise((resolve) => setTimeout(resolve, 3000))]);
        const afterLimit = outcome;
        const idle = corePool.idleCount;
        await blocker.query('ROLLBACK');
        await handoff;
        assert.ok(afterLimit instanceof Error, String(afterLimit));
        assert.equal(idle, 1);
        const state = async () =>
          (
            await f.pool.query(
              `SELECT delivery.queue_handoff_state,inbox.state FROM shopify_webhook_deliveries delivery
              JOIN inbox_messages inbox ON inbox.id=delivery.inbox_id WHERE inbox.id=$1`,
              [f.receipt.id],
            )
          ).rows[0];
        // PostgreSQL cancelled the statement, so no job exists and the next delivery may send it.
        assert.deepEqual(await state(), { queue_handoff_state: 'unconfirmed', state: 'pending' });
        assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), []);
        assert.equal((await queue.ensureWebhookEnqueued(f.receipt.id)).status, 'enqueued');
        assert.equal((await queue.ensureWebhookEnqueued(f.receipt.id)).status, 'already_enqueued');
        assert.deepEqual(await state(), { queue_handoff_state: 'confirmed', state: 'pending' });
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
        await queue.stop();
        await core.close();
        await f.close();
      }
    },
  );
}

test('handoffs that share one connection through a queue stall lose no delivery', postgres, async () => {
  const f = await fixture();
  const corePool = new Pool({ connectionString: f.connectionString, max: 1, connectionTimeoutMillis: 300 });
  const core = createDurableCore(corePool);
  const queue = createPgBossRuntime({
    connectionString: f.connectionString,
    schema: f.schema,
    webhookHandoff: core.webhooks,
    timeouts: { connectionTimeoutMillis: 1000, statement_timeout: 1000, query_timeout: 2000 },
  });
  const blocker = await f.pool.connect();
  try {
    const ids = [f.receipt.id];
    for (let index = 0; index < 3; index++) {
      const receipt = await f.core.webhooks.receive({
        shopDomain: `m${randomUUID().replaceAll('-', '')}.myshopify.com`,
        deliveryId: randomUUID(),
        topic: 'app/uninstalled',
        apiVersion: '2026-07',
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(JSON.stringify({ id: '123', myshopify_domain: null })),
      });
      ids.push(receipt.id);
    }
    await queue.start();
    await blocker.query('BEGIN');
    await blocker.query(`LOCK TABLE ${f.schema}.job_common IN ACCESS EXCLUSIVE MODE`);
    const stalled = await Promise.allSettled(ids.map((id) => queue.ensureWebhookEnqueued(id)));
    assert.deepEqual(new Set(stalled.map(({ status }) => status)), new Set(['rejected']));
    await blocker.query('ROLLBACK');
    const recovered = [];
    for (const id of ids) recovered.push((await queue.ensureWebhookEnqueued(id)).status);
    assert.deepEqual(
      recovered,
      ids.map(() => 'enqueued'),
    );
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await queue.stop();
    await core.close();
    await f.close();
  }
});

test(
  'real pg-boss expiry maintenance preserves sole facts and removes only exact associated jobs',
  postgres,
  async () => {
    const f = await fixture();
    try {
      await f.queue.ensureWebhookEnqueued(f.receipt.id);
      const refreshId = await f.queue.enqueueRefresh(randomUUID(), 1);
      const unrelatedId = randomUUID();
      await f.boss.send(WEBHOOK_QUEUE, { inboxId: unrelatedId }, { id: unrelatedId });
      await f.pool.query(
        `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1`,
        [f.receipt.id],
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      const result = await durableHandlers.maintainWebhookRetention(f.core, f.queue);
      assert.ok(result.erasedIds.length > 0);
      assert.ok(result.blockedUninstallIds.includes(f.receipt.id));
      assert.ok(result.unresolvedExpiredIds.includes(f.receipt.id));
      assert.ok(result.cleanedIds.includes(f.receipt.id));
      assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), []);
      assert.equal(required(await f.boss.findJobs(REFRESH_QUEUE, { id: refreshId })).length, 1);
      assert.equal(required(await f.boss.findJobs(WEBHOOK_QUEUE, { id: unrelatedId })).length, 1);
      assert.equal(
        required(
          await f.pool.query('SELECT octet_length(payload) AS bytes FROM inbox_messages WHERE id=$1', [f.receipt.id]),
        ).rows[0].bytes,
        0,
      );
      await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /expired/);
      const handlers = durableHandlers.createDurableWorkerHandlers(f.core, {
        async refresh() {
          throw new Error('unexpected refresh');
        },
      });
      assert.equal(
        await handlers.processInbox(f.receipt.id, {
          jobId: f.receipt.id,
          attempt: 0,
          signal: new AbortController().signal,
        }),
        'expired',
      );
    } finally {
      await f.close();
    }
  },
);

test('real pg-boss worker failure output excludes arbitrary payload-bearing errors', postgres, async () => {
  const f = await fixture();
  try {
    await f.queue.ensureWebhookEnqueued(f.receipt.id);
    await f.queue.work({
      async processInbox() {
        throw new Error('synthetic-body-SECRET');
      },
      async refreshCredential() {
        throw new Error('unexpected refresh');
      },
    });
    let failed: JobWithMetadata<unknown> | undefined;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      [failed] = await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id });
      if (failed?.state === 'retry') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(failed?.state, 'retry');
    assert.deepEqual(failed.data, { inboxId: f.receipt.id });
    assert.doesNotMatch(JSON.stringify(failed.output), /SECRET/);
    assert.match(JSON.stringify(failed.output), /Webhook processing failed/);
    assert.equal(failed.retryLimit, 5);
  } finally {
    await f.close();
  }
});

test('real pg-boss terminal retry metadata cannot be reset or recreated', postgres, async () => {
  const f = await fixture();
  try {
    const domain = required(await f.core.webhooks.getById(f.receipt.id)).shopDomain;
    await f.core.transactions.run((tx) =>
      f.core.tenants.createShop(tx, {
        shopId: randomUUID(),
        shopDomain: domain,
        shopifyShopId: '123',
      }),
    );
    await f.queue.ensureWebhookEnqueued(f.receipt.id);
    for (let attempt = 0; attempt <= 5; attempt++) {
      const [job] = await f.boss.fetch(WEBHOOK_QUEUE, { batchSize: 1, includeMetadata: true });
      assert(job);
      assert.equal(job.id, f.receipt.id);
      assert.equal(job.retryCount, attempt);
      assert.equal(job.retryLimit, 5);
      await f.boss.fail(
        WEBHOOK_QUEUE,
        { id: job.id, retryCount: job.retryCount },
        { errorClass: 'SyntheticProcessingFailure' },
      );
      if (attempt < 5) {
        assert.equal(required((await f.boss.findJobs(WEBHOOK_QUEUE, { id: job.id }))[0]).state, 'retry');
        // Advance only this disposable test job's schedule through the public
        // API. Queue policy, retryCount and retryLimit remain the pinned values.
        await f.boss.update(WEBHOOK_QUEUE, undefined, { id: job.id, startAfter: new Date(0) });
      }
    }
    const [failed] = await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id });
    assert(failed);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.retryCount, 5);
    assert.equal(await durableHandlers.recoverPendingUninstalls(f.core, f.queue), 0);
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /exhausted/);
    assert.equal(required((await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }))[0]).state, 'failed');
    await f.boss.deleteJob(WEBHOOK_QUEUE, f.receipt.id);
    await assert.rejects(f.queue.ensureWebhookEnqueued(f.receipt.id), /exhausted/);
    assert.deepEqual(await f.boss.findJobs(WEBHOOK_QUEUE, { id: f.receipt.id }), []);
  } finally {
    await f.close();
  }
});

test(
  'a privacy receipt whose real pg-boss job is exhausted and marked failed is recovered (#863)',
  postgres,
  async () => {
    const f = await fixture();
    try {
      const domain = required(await f.core.webhooks.getById(f.receipt.id)).shopDomain;
      await f.core.transactions.run((tx) =>
        f.core.tenants.createShop(tx, { shopId: randomUUID(), shopDomain: domain, shopifyShopId: '123' }),
      );
      const delivery = {
        shopDomain: domain,
        topic: 'customers/redact',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from('{"shop_id":123,"customer":{"id":1},"orders_to_redact":[99]}'),
      };
      const redact = await f.core.webhooks.receive(delivery);
      await f.queue.ensureWebhookEnqueued(redact.id);
      await exhaustJob(f, redact.id);
      // Shopify redelivers: the handoff finds the failed job and marks the receipt failed and exhausted.
      await assert.rejects(f.queue.ensureWebhookEnqueued(redact.id), /exhausted/);
      const before = required(
        await f.pool.query(
          `SELECT inbox.state,delivery.queue_handoff_state FROM inbox_messages inbox
         JOIN shopify_webhook_deliveries delivery ON delivery.inbox_id=inbox.id WHERE inbox.id=$1`,
          [redact.id],
        ),
      ).rows[0];
      assert.deepEqual(before, { state: 'failed', queue_handoff_state: 'exhausted' });
      await f.pool.query(`UPDATE inbox_messages SET received_at=received_at-interval '2 hours' WHERE id=$1`, [
        redact.id,
      ]);
      const recovery = await durableHandlers.recoverCustomerPrivacy(f.core, f.queue);
      assert.equal(recovery.recovered, 1);
      assert.equal(recovery.overdue, 0);
      assert.equal(
        required(await f.pool.query('SELECT state FROM inbox_messages WHERE id=$1', [redact.id])).rows[0].state,
        'processed',
      );
      assert.equal(
        required(await f.pool.query('SELECT operation FROM customer_privacy_receipts WHERE inbox_id=$1', [redact.id]))
          .rows[0].operation,
        'ERASURE_STAGED',
      );
    } finally {
      await f.close();
    }
  },
);

test('restricted consumer grants permit only required retention and queue metadata writes', postgres, async () => {
  const f = await fixture();
  const role = `retention_${randomUUID().replaceAll('-', '')}`;
  const testPassword = randomUUID().replaceAll('-', '');
  let restrictedCore: DurableCore | undefined;
  let restrictedQueue: PgBossRuntime | undefined;
  let restrictedPool: Pool | undefined;
  try {
    const domain = required(await f.core.webhooks.getById(f.receipt.id)).shopDomain;
    await f.core.transactions.run((tx) =>
      f.core.tenants.createShop(tx, {
        shopId: randomUUID(),
        shopDomain: domain,
        shopifyShopId: '123',
      }),
    );
    const grants = required(
      await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8'),
    ).replaceAll('pgboss', f.schema);
    await f.pool.query(grants);
    await f.pool.query(await readFile(new URL('../../../scripts/privacy/runtime-grants.sql', import.meta.url), 'utf8'));
    await f.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${testPassword}'; GRANT insignia_queue_consume TO ${role}`);
    const url = new URL(f.connectionString);
    url.username = role;
    // Disposable synthetic credentials work with both local trust and CI SCRAM.
    url.password = testPassword;
    restrictedPool = new Pool({ connectionString: url.href });
    restrictedCore = createDurableCore(new Pool({ connectionString: url.href }));
    restrictedQueue = createPgBossRuntime({
      connectionString: url.href,
      schema: f.schema,
      webhookHandoff: restrictedCore.webhooks,
      credentialKeysReady: true,
    });
    await restrictedQueue.start();
    await f.pool.query(
      'REVOKE UPDATE(queue_recovery_selected_at) ON shopify_webhook_deliveries FROM insignia_queue_consume',
    );
    await assert.rejects(restrictedCore.webhooks.selectUninstallRecoveryIds(1), { code: '42501' });
    assert.equal(
      required(
        await f.pool.query('SELECT queue_recovery_selected_at FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
          f.receipt.id,
        ]),
      ).rows[0].queue_recovery_selected_at,
      null,
    );
    await f.pool.query(
      'GRANT UPDATE(queue_recovery_selected_at) ON shopify_webhook_deliveries TO insignia_queue_consume',
    );
    assert.deepEqual(await restrictedCore.webhooks.selectUninstallRecoveryIds(1), [f.receipt.id]);
    assert.equal(
      required(
        await f.pool.query(
          "SELECT has_column_privilege('insignia_queue_enqueue','shopify_webhook_deliveries','queue_recovery_selected_at','UPDATE') AS allowed",
        ),
      ).rows[0].allowed,
      false,
    );
    // #863: privacy recovery runs on the existing queue and privacy grants alone.
    const redact = await f.core.webhooks.receive({
      shopDomain: domain,
      topic: 'customers/redact',
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from('{"shop_id":123,"customer":{"id":1},"orders_to_redact":[99]}'),
    });
    await f.pool.query(`UPDATE inbox_messages SET received_at=received_at-interval '2 hours' WHERE id=$1`, [redact.id]);
    const recovery = await durableHandlers.recoverCustomerPrivacy(restrictedCore, restrictedQueue);
    assert.deepEqual(recovery, { recovered: 1, failed: 0, overdue: 0 });
    assert.equal(
      required(await f.pool.query('SELECT state FROM inbox_messages WHERE id=$1', [redact.id])).rows[0].state,
      'processed',
    );
    await restrictedQueue.ensureWebhookEnqueued(f.receipt.id);
    await f.pool.query(
      `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1`,
      [f.receipt.id],
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const result = await durableHandlers.maintainWebhookRetention(restrictedCore, restrictedQueue);
    assert.ok(result.erasedIds.length > 0);
    assert.ok(result.blockedUninstallIds.includes(f.receipt.id));
    assert.ok(result.cleanedIds.includes(f.receipt.id));
    for (const statement of [
      "UPDATE inbox_messages SET payload=''::bytea WHERE false",
      "UPDATE inbox_messages SET erasure_state='erased' WHERE false",
      'UPDATE inbox_messages SET purge_after=clock_timestamp()',
      'UPDATE inbox_messages SET collected_at=clock_timestamp()',
      "UPDATE inbox_messages SET payload_sha256=repeat('a',64)",
      "UPDATE shopify_webhook_deliveries SET delivery_id='rewrite'",
      'CREATE TABLE public.retention_escape(id int)',
    ])
      await assert.rejects(restrictedPool.query(statement), { code: '42501' });
  } finally {
    if (restrictedQueue) await restrictedQueue.stop();
    if (restrictedCore) await restrictedCore.close();
    if (restrictedPool) await restrictedPool.end();
    await f.pool.query(`DROP OWNED BY ${role}; DROP ROLE IF EXISTS ${role}`);
    await f.close();
  }
});

test('real deleted-job cleanup ACK loss leaves a durable retryable cleanup marker', postgres, async () => {
  const f = await fixture();
  try {
    await f.queue.ensureWebhookEnqueued(f.receipt.id);
    await f.pool.query(
      `UPDATE inbox_messages SET purge_after=clock_timestamp()+interval '20 milliseconds' WHERE id=$1`,
      [f.receipt.id],
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    await f.core.webhooks.eraseExpiredPayloads(100);
    const remove = f.boss.deleteJob.bind(f.boss);
    f.boss.deleteJob = async (...args) => {
      await remove(...args);
      throw new Error('synthetic cleanup ACK loss');
    };
    await assert.rejects(
      f.core.webhooks.cleanupExpiredQueueJobs(100, (id) => f.queue.removeExpiredWebhookJob(id)),
      /ACK loss/,
    );
    assert.equal(
      required(
        await f.pool.query('SELECT queue_cleanup_pending FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
          f.receipt.id,
        ]),
      ).rows[0].queue_cleanup_pending,
      true,
    );
    f.boss.deleteJob = remove;
    assert.ok(
      required(
        await f.core.webhooks.cleanupExpiredQueueJobs(100, (id) => f.queue.removeExpiredWebhookJob(id)),
      ).includes(f.receipt.id),
    );
    assert.equal(
      required(
        await f.pool.query('SELECT queue_cleanup_pending FROM shopify_webhook_deliveries WHERE inbox_id=$1', [
          f.receipt.id,
        ]),
      ).rows[0].queue_cleanup_pending,
      false,
    );
  } finally {
    await f.close();
  }
});

test(
  'enqueue-only queue role cannot acknowledge application handoff; narrow metadata grants can',
  postgres,
  async () => {
    const f = await fixture();
    const role = `retention_producer_${randomUUID().replaceAll('-', '')}`;
    const testPassword = randomUUID().replaceAll('-', '');
    let producerCore: DurableCore | undefined;
    let producerQueue: PgBossRuntime | undefined;
    let producerPool: Pool | undefined;
    try {
      await f.pool.query(
        required(
          await readFile(new URL('../../../scripts/worker/queue-roles.sql', import.meta.url), 'utf8'),
        ).replaceAll('pgboss', f.schema),
      );
      await f.pool.query(
        `CREATE ROLE ${role} LOGIN PASSWORD '${testPassword}'; GRANT insignia_queue_enqueue TO ${role}`,
      );
      const url = new URL(f.connectionString);
      url.username = role;
      url.password = testPassword;
      producerPool = new Pool({ connectionString: url.href });
      producerCore = createDurableCore(new Pool({ connectionString: url.href }));
      producerQueue = createPgBossRuntime({
        connectionString: url.href,
        schema: f.schema,
        webhookHandoff: producerCore.webhooks,
      });
      await producerQueue.start();
      await assert.rejects(producerQueue.ensureWebhookEnqueued(f.receipt.id), { code: '42501' });
      // This tests only the additional handoff component, not all web ingress or
      // production role provisioning. The actual production grants remain unknown.
      await f.pool.query(`GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT(id,source,retention_class,erasure_state,purge_after,state,last_error_class) ON inbox_messages TO ${role};
      GRANT UPDATE(state,last_error_class) ON inbox_messages TO ${role};
      GRANT SELECT(inbox_id,queue_handoff_state) ON shopify_webhook_deliveries TO ${role};
      GRANT UPDATE(queue_handoff_state,queue_cleanup_pending) ON shopify_webhook_deliveries TO ${role}`);
      assert.deepEqual(await producerQueue.ensureWebhookEnqueued(f.receipt.id), {
        inboxId: f.receipt.id,
        status: 'enqueued',
      });
      assert.deepEqual(await producerQueue.ensureWebhookEnqueued(f.receipt.id), {
        inboxId: f.receipt.id,
        status: 'already_enqueued',
      });
      await assert.rejects(producerPool.query('SELECT payload FROM inbox_messages'), { code: '42501' });
      await assert.rejects(producerPool.query('UPDATE inbox_messages SET purge_after=clock_timestamp()'), {
        code: '42501',
      });
      await assert.rejects(producerPool.query('DELETE FROM inbox_messages'), { code: '42501' });
    } finally {
      await producerQueue?.stop();
      await producerCore?.close();
      await producerPool?.end();
      await f.pool.query(`DROP OWNED BY ${role}; DROP ROLE IF EXISTS ${role}`);
      await f.close();
    }
  },
);
