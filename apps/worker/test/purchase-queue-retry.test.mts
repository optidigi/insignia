function required<T>(value: T | null | undefined): T {
  assert(value != null);
  return value;
}

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDurableCore, PURCHASE_RECEIPT_RETRY_BASE_SECONDS } from '@insignia/database';
import { Pool } from 'pg';
import { type JobWithMetadata, PgBoss } from 'pg-boss';
import { installQueue } from '../../../scripts/database/install-queue.mts';
import { createDurableWorkerHandlers } from '../dist/handlers.js';
import { createPurchaseRunner } from '../dist/purchase-runner.js';
import { createPgBossRuntime, WEBHOOK_QUEUE } from '../dist/runtime.js';

const connectionString = process.env.DATABASE_URL;
const postgres = { skip: !connectionString && process.env.INSIGNIA_REQUIRE_POSTGRES_TEST !== '1', timeout: 60_000 };

test('#794: a failed order receipt is retried by its queue job once due, not deferred', postgres, async () => {
  assert.ok(connectionString, 'Owned PostgreSQL test DATABASE_URL is required');
  const admin = new Pool({ connectionString });
  const database = `m794_retry_${randomUUID().replaceAll('-', '')}`;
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
      orderId = 'gid://shopify/Order/794001';
    await core.transactions.run((tx) => core.tenants.createShop(tx, { shopId, shopDomain }));
    const received = await core.webhooks.receive({
      shopDomain,
      topic: 'orders/paid',
      apiVersion: '2026-07',
      deliveryId: randomUUID(),
      triggeredAt: new Date(),
      eventId: null,
      name: null,
      rawBody: Buffer.from(JSON.stringify({ id: '794001', admin_graphql_api_id: orderId, total_price: '0.01' })),
    });
    let reads = 0;
    const runner = createPurchaseRunner({
      core,
      orders: {
        async read(target) {
          // The first read fails as a transient Shopify-side change would (#794: `order_changed`).
          if (++reads === 1) throw new Error('order changed during the read');
          return {
            ...target,
            sourceApiVersion: '2026-07',
            complete: true,
            contextVerified: false,
            country: null,
            marketId: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
            observedAt: '2026-12-01T00:01:00.000Z',
            currency: 'EUR',
            totalPriceMinor: '100',
            financialStatus: 'PAID',
            cancelledAt: null,
            test: true,
            edited: false,
            lines: [],
            refunds: [],
            transactions: [],
          };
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
    const outcomes: unknown[] = [];
    await queue.ensureWebhookEnqueued(received.id);
    await queue.work({
      async processInbox(inboxId, context) {
        const outcome = await handlers.processInbox(inboxId, context);
        outcomes.push(outcome);
        return outcome;
      },
      refreshCredential: handlers.refreshCredential,
    });

    const waitFor = async (state: string, ms: number) => {
      const deadline = Date.now() + ms;
      let job: JobWithMetadata<unknown> | undefined;
      while (Date.now() < deadline) {
        [job] = await boss.findJobs(WEBHOOK_QUEUE, { id: received.id });
        if (job?.state === state) return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail(`queue job did not reach ${state}; last ${job?.state}`);
    };
    const retry = await waitFor('retry', 15_000);
    assert.equal(retry.retryDelay, PURCHASE_RECEIPT_RETRY_BASE_SECONDS);
    const inbox = (
      await pool.query<{ attempts: number; next_attempt_at: Date; due_before_job: boolean }>(
        `SELECT m.attempts,m.next_attempt_at,m.next_attempt_at<=j.start_after AS due_before_job
         FROM inbox_messages m JOIN ${schema}.job j ON j.id=m.id WHERE m.id=$1`,
        [received.id],
      )
    ).rows[0];
    assert.equal(required(inbox).attempts, 1);
    // One schedule: the queue retry starts no earlier than the receipt's own next attempt.
    assert.equal(required(inbox).due_before_job, true);

    const completed = await waitFor('completed', 30_000);
    assert.equal(completed.retryCount, 1);
    assert.deepEqual(outcomes, [undefined]);
    assert.equal(required(await core.webhooks.getById(received.id)).state, 'processed');
    assert.equal(reads, 2);
  } finally {
    await queue?.stop();
    await core.close();
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.end();
  }
});
