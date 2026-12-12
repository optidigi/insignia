import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDurableCore, PURCHASE_RECEIPT_ATTEMPTS } from '@insignia/database';
import { Pool } from 'pg';
import { type JobWithMetadata, PgBoss } from 'pg-boss';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { createDurableWorkerHandlers } from '../dist/handlers.js';
import { createPurchaseRunner } from '../dist/purchase-runner.js';
import { QUEUE_POLICY } from '../dist/queue-contract.js';
import { createPgBossRuntime, WEBHOOK_QUEUE } from '../dist/runtime.js';

const connectionString = process.env.DATABASE_URL;
const postgres = { skip: !connectionString && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1', timeout: 120_000 };

test(
  '#794: an order receipt that outlasts its queue attempts stays with the recovery pass, also after a duplicate delivery',
  postgres,
  async () => {
    assert.ok(connectionString, 'Owned PostgreSQL test DATABASE_URL is required');
    const admin = new Pool({ connectionString });
    const database = `m794_handoff_${randomUUID().replaceAll('-', '')}`;
    const url = new URL(connectionString);
    url.pathname = `/${database}`;
    await admin.query(`CREATE DATABASE ${database}`);
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const pool = new Pool({ connectionString: url.href });
    const core = createDurableCore(new Pool({ connectionString: url.href }));
    let queue: ReturnType<typeof createPgBossRuntime> | undefined;
    try {
      await promisify(execFile)(
        `${root}node_modules/.bin/dbmate`,
        ['--no-dump-schema', '--migrations-dir', `${root}packages/database/migrations`, 'up'],
        { cwd: root, env: { ...process.env, DATABASE_URL: url.href }, timeout: 30_000 },
      );
      const schema = `pgboss_794_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      await installQueue(url.href, schema);
      const boss = new PgBoss({
        connectionString: url.href,
        schema,
        migrate: false,
        createSchema: false,
        schedule: false,
        supervise: false,
      });
      queue = createPgBossRuntime({ boss, webhookHandoff: core.webhooks, credentialKeysReady: true });
      await queue.start();

      const shopId = randomUUID(),
        shopDomain = `${shopId}.myshopify.com`,
        orderId = 'gid://shopify/Order/794002';
      await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain }));
      const delivery = {
        shopDomain,
        topic: 'orders/paid',
        apiVersion: '2026-07',
        deliveryId: randomUUID(),
        triggeredAt: new Date(),
        eventId: null,
        name: null,
        rawBody: Buffer.from(JSON.stringify({ id: '794002', admin_graphql_api_id: orderId, total_price: '0.01' })),
      };
      const received = await core.webhooks.receive({ ...delivery });
      let reads = 0;
      // Shopify keeps failing for longer than the queue's attempts last.
      const runner = createPurchaseRunner({
        core,
        orders: {
          async read() {
            reads++;
            throw new Error('Shopify unavailable');
          },
        },
      });
      const handlers = createDurableWorkerHandlers(
        core,
        {
          async refresh() {
            throw new Error('no provider requests');
          },
        },
        runner,
      );
      await queue.ensureWebhookEnqueued(received.id);
      await queue.work(handlers);

      const job = async (): Promise<JobWithMetadata<unknown> | undefined> =>
        (await boss.findJobs(WEBHOOK_QUEUE, { id: received.id }))[0];
      const receipt = async () =>
        (
          await pool.query<{ state: string; attempts: number; last_error_class: string | null; handoff: string }>(
            `SELECT m.state,m.attempts,m.last_error_class,d.queue_handoff_state AS handoff
           FROM inbox_messages m JOIN shopify_webhook_deliveries d ON d.inbox_id=m.id WHERE m.id=$1`,
            [received.id],
          )
        ).rows[0];
      const recoverable = async () =>
        (await core.purchases.selectPurchaseRecoveryHints(10)).some((hint) => hint.inboxId === received.id);
      // Time passes for both schedules alike: after each failed attempt the receipt and the queue retry
      // are made due at once (the queue retry is never due before the receipt).
      const deadline = Date.now() + 100_000;
      let settled: JobWithMetadata<unknown> | undefined;
      while (Date.now() < deadline) {
        settled = await job();
        if (settled?.state === 'completed' || settled?.state === 'failed') break;
        if (settled?.state === 'retry' && settled.startAfter.getTime() > Date.now()) {
          await pool.query(
            `UPDATE inbox_messages SET next_attempt_at=clock_timestamp() WHERE id=$1 AND state='failed'`,
            [received.id],
          );
          await boss.update(WEBHOOK_QUEUE, undefined, { id: received.id, startAfter: new Date(0) });
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const last = required(settled);
      // Every queue attempt read the order; the last one handed the receipt over instead of failing its job.
      assert.equal(last.state, 'completed');
      assert.equal(last.retryCount, QUEUE_POLICY.retryLimit);
      assert.equal(reads, QUEUE_POLICY.retryLimit + 1);
      const attempts = QUEUE_POLICY.retryLimit + 1;
      assert.ok(attempts < PURCHASE_RECEIPT_ATTEMPTS);
      assert.deepEqual(required(await receipt()), {
        state: 'failed',
        attempts,
        last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
        handoff: 'confirmed',
      });
      await pool.query(`UPDATE inbox_messages SET next_attempt_at=clock_timestamp() WHERE id=$1`, [received.id]);
      assert.equal(await recoverable(), true);

      // A duplicate of the same Shopify delivery reaches the web route's handoff again.
      const duplicate = await core.webhooks.receive({ ...delivery });
      assert.equal(duplicate.id, received.id);
      assert.deepEqual(await queue.ensureWebhookEnqueued(received.id), {
        inboxId: received.id,
        status: 'already_enqueued',
      });
      assert.deepEqual(required(await receipt()), {
        state: 'failed',
        attempts,
        last_error_class: 'PURCHASE_RECONCILIATION_UNAVAILABLE',
        handoff: 'confirmed',
      });
      // The recovery pass still owns the receipt's remaining attempts.
      assert.equal(await recoverable(), true);
    } finally {
      await queue?.stop();
      await core.close();
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    }
  },
);
function required<T>(value: T | null | undefined): T {
  assert(value != null);
  return value;
}
