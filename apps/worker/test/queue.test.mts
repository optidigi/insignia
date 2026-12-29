import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import {
  PURCHASE_RECEIPT_ATTEMPTS,
  PURCHASE_RECEIPT_RETRY_BASE_SECONDS,
  PURCHASE_RECEIPT_RETRY_CAP_SECONDS,
  PurchaseStateError,
} from '@insignia/database';
import { createObservability } from '@insignia/observability';
import { ShopifyOrderReadError } from '@insignia/shopify';
import type { Request as BossRequest, SendOptions } from 'pg-boss';
import { PurchaseReceiptFailure, WorkerTargetFailure } from '../dist/failure-detail.js';
import { QUEUE_POLICY, WEBHOOK_JOB_RETRY_DELAY_SECONDS } from '../dist/queue-contract.js';
import {
  createPgBossRuntime,
  type QueueAdapter,
  type QueueAttempt,
  type QueueJob,
  REFRESH_QUEUE,
  WEBHOOK_QUEUE,
} from '../dist/runtime.js';
import { queueBoundaryHandoff } from './queue-handoff-fixture.mts';
import { barrier } from './support/barrier.mts';

type Call = string | [string, ...unknown[]];
type FakeBoss = Omit<QueueAdapter, 'getQueue'> & {
  getQueue(name: string): Promise<Record<string, unknown> | null>;
  jobs: Map<string, QueueJob>;
  workers: Map<string, (jobs: QueueAttempt[]) => Promise<void>>;
  calls: Call[];
  retry(name: string, id: string): Promise<{ affected: number }>;
};
function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}
function fakeBoss(): FakeBoss {
  const jobs = new Map<string, QueueJob>();
  const workers = new Map<string, (jobs: QueueAttempt[]) => Promise<void>>();
  const calls: Call[] = [];
  return {
    jobs,
    workers,
    calls,
    async start() {
      calls.push('start');
      return this;
    },
    async stop(options) {
      calls.push(['stop', options]);
    },
    async getQueue(name) {
      calls.push(['getQueue', name]);
      return {
        name,
        ...QUEUE_POLICY,
        table: 'job_common',
        notify: false,
        paused: false,
        deadLetter: null,
        heartbeatSeconds: null,
        retryDelayMax: null,
      };
    },
    async send(input: BossRequest | string, data?: object | null, options?: SendOptions) {
      const name = typeof input === 'string' ? input : input.name;
      if (typeof input !== 'string') {
        data = input.data;
        options = input.options;
      }
      calls.push(['send', name, data, options]);
      const id = options?.id ?? randomUUID();
      if (jobs.has(id)) return null;
      jobs.set(id, { id, name, data, state: 'created' });
      return id;
    },
    async findJobs(name, options) {
      calls.push(['findJobs', name, options]);
      const job = jobs.get(options.id);
      return job?.name === name ? [job] : [];
    },
    async deleteJob(name, id) {
      assert(typeof id === 'string');
      const job = jobs.get(id);
      if (job?.name === name) jobs.delete(id);
      return {};
    },
    async retry(name: string, id: string) {
      calls.push(['retry', name, id]);
      const job = jobs.get(id);
      if (job?.name === name && job.state === 'failed') job.state = 'retry';
      return { affected: job?.state === 'retry' ? 1 : 0 };
    },
    async work(name, options, handler) {
      calls.push(['work', name, options]);
      workers.set(name, handler);
      return randomUUID();
    },
    async offWork(name, options) {
      calls.push(['offWork', name, options]);
    },
    async schemaVersion() {
      return 49;
    },
  };
}

test('enqueue confirms exact inbox identity, including completed job replay', async () => {
  const boss = fakeBoss();
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss });
  const inboxId = randomUUID();
  await queue.start();
  assert.deepEqual(await queue.ensureWebhookEnqueued(inboxId), { inboxId, status: 'enqueued' });
  required(boss.jobs.get(inboxId)).state = 'completed';
  assert.deepEqual(await queue.ensureWebhookEnqueued(inboxId), { inboxId, status: 'already_enqueued' });
  assert.ok(
    boss.calls.some(
      (call) =>
        Array.isArray(call) &&
        call[0] === 'findJobs' &&
        call[1] === WEBHOOK_QUEUE &&
        typeof call[2] === 'object' &&
        call[2] !== null &&
        'id' in call[2] &&
        call[2].id === inboxId,
    ),
  );
  assert.deepEqual(required(boss.jobs.get(inboxId)).data, { inboxId });
  assert.equal(await queue.schemaVersion(), 49);
  await queue.stop();
});

test('a webhook job carries the order receipt backoff base as its retry delay (#794)', async () => {
  const boss = fakeBoss();
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss });
  const inboxId = randomUUID();
  await queue.start();
  await queue.ensureWebhookEnqueued(inboxId);
  assert.deepEqual(
    boss.calls.filter((call) => Array.isArray(call) && call[0] === 'send'),
    [['send', WEBHOOK_QUEUE, { inboxId }, { id: inboxId, retryDelay: PURCHASE_RECEIPT_RETRY_BASE_SECONDS }]],
  );
  await queue.stop();
});

test('no queue retry of an order receipt is due before the receipt (#794)', () => {
  assert.equal(WEBHOOK_JOB_RETRY_DELAY_SECONDS, PURCHASE_RECEIPT_RETRY_BASE_SECONDS);
  // pg-boss 12 (plans.js, failJobs): the backoff's earliest value is the random() = 0 case.
  const earliestQueueRetry = (retryDelay: number, retryCount: number) =>
    retryDelay * (2 ** Math.min(16, retryCount + 1) / 2);
  const receiptWait = (attempts: number) =>
    Math.min(PURCHASE_RECEIPT_RETRY_CAP_SECONDS, PURCHASE_RECEIPT_RETRY_BASE_SECONDS * 2 ** (attempts - 1));
  for (let retryCount = 0; retryCount < QUEUE_POLICY.retryLimit; retryCount++) {
    assert.ok(retryCount + 1 < PURCHASE_RECEIPT_ATTEMPTS);
    assert.ok(earliestQueueRetry(WEBHOOK_JOB_RETRY_DELAY_SECONDS, retryCount) >= receiptWait(retryCount + 1));
    assert.ok(2 * (2 ** Math.min(16, retryCount + 1) / 2) * 2 < receiptWait(retryCount + 1));
  }
});

test('omitted durable handoff port fails closed before any job inspection or send', async () => {
  const boss = fakeBoss();
  // @ts-expect-error Deliberately omit the required durable port to qualify fail-closed runtime admission.
  const queue = createPgBossRuntime({ boss });
  await queue.start();
  await assert.rejects(queue.ensureWebhookEnqueued(randomUUID()), /Durable webhook queue handoff is unavailable/);
  assert.equal(
    boss.calls.some((call) => call[0] === 'send' || call[0] === 'findJobs'),
    false,
  );
  await queue.stop();
});

test('null send without same persisted job is retryable, never an acknowledgement', async () => {
  const boss = fakeBoss();
  boss.send = async () => null;
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss });
  await queue.start();
  await assert.rejects(queue.ensureWebhookEnqueued(randomUUID()), /missing/);
  boss.jobs.set('01234567-89ab-4cde-8123-456789abcdef', {
    id: '01234567-89ab-4cde-8123-456789abcdef',
    name: WEBHOOK_QUEUE,
    data: { inboxId: 'different-id' },
    state: 'created',
  });
  await assert.rejects(queue.ensureWebhookEnqueued('01234567-89ab-4cde-8123-456789abcdef'), /identity mismatch/);
  required(boss.jobs.get('01234567-89ab-4cde-8123-456789abcdef')).data = {
    inboxId: '01234567-89ab-4cde-8123-456789abcdef',
  };
  required(boss.jobs.get('01234567-89ab-4cde-8123-456789abcdef')).state = 'failed';
  await assert.rejects(queue.ensureWebhookEnqueued('01234567-89ab-4cde-8123-456789abcdef'), /exhausted/);
  assert.equal(required(boss.jobs.get('01234567-89ab-4cde-8123-456789abcdef')).state, 'failed');
  assert.equal(
    boss.calls.some((call) => call[0] === 'retry'),
    false,
  );
});

test('workers pass IDs only to injected durable handlers; failed attempt retries safely', async () => {
  const boss = fakeBoss();
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss, credentialKeysReady: true });
  const inboxId = randomUUID();
  const shopId = randomUUID();
  const calls: [string, ...unknown[]][] = [];
  await queue.start();
  const refreshId = await queue.enqueueRefresh(shopId, 7);
  assert.equal(required(boss.jobs.get(refreshId)).name, REFRESH_QUEUE);
  assert.deepEqual(required(boss.jobs.get(refreshId)).data, { shopId, installationGeneration: 7 });
  await queue.work({
    async processInbox(id) {
      calls.push(['inbox', id]);
      if (calls.length === 1) throw new Error('synthetic crash before acknowledgement');
      return undefined;
    },
    async refreshCredential(id, generation) {
      calls.push(['refresh', id, generation]);
      return undefined;
    },
  });
  const webhookHandler = required(boss.workers.get(WEBHOOK_QUEUE));
  const job = {
    id: inboxId,
    name: WEBHOOK_QUEUE,
    state: 'active' as const,
    data: { inboxId },
    retryCount: 0,
    retryLimit: 5,
    signal: new AbortController().signal,
  };
  await assert.rejects(webhookHandler([job]), /Webhook processing failed/);
  await webhookHandler([{ ...job, retryCount: 1 }]);
  assert.deepEqual(calls.slice(0, 2), [
    ['inbox', inboxId],
    ['inbox', inboxId],
  ]);
  const refreshHandler = required(boss.workers.get(REFRESH_QUEUE));
  await refreshHandler([
    {
      id: refreshId,
      name: REFRESH_QUEUE,
      state: 'active',
      data: { shopId, installationGeneration: 7 },
      retryCount: 0,
      retryLimit: 5,
      signal: new AbortController().signal,
    },
  ]);
  assert.deepEqual(calls[2], ['refresh', shopId, 7]);
  const metrics = await queue.observability.registry.metrics();
  assert.match(metrics, /insignia_inbox_processing_total\{outcome="failure"\} 1/);
  assert.match(metrics, /insignia_inbox_processing_total\{outcome="success"\} 1/);
  assert.match(metrics, /insignia_credential_refresh_total\{outcome="success"\} 1/);
  await queue.stop();
  assert.deepEqual(boss.calls.at(-1), ['stop', { graceful: true, timeout: 30_000 }]);
});

async function webhookWorker(process: () => Promise<'deferred' | 'expired' | 'exhausted' | undefined>) {
  const lines: Record<string, unknown>[] = [];
  const observability = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        const { time: _time, ...line } = JSON.parse(String(chunk));
        if (line.event !== 'worker_started') lines.push(line);
        done();
      },
    }),
  });
  const boss = fakeBoss();
  const queue = createPgBossRuntime({
    webhookHandoff: queueBoundaryHandoff,
    boss,
    credentialKeysReady: true,
    observability,
  });
  await queue.start();
  await queue.work({ processInbox: process, refreshCredential: async () => undefined });
  const handler = required(boss.workers.get(WEBHOOK_QUEUE));
  const inboxId = randomUUID();
  const attempt = (retryCount: number, retryLimit: number = QUEUE_POLICY.retryLimit) =>
    handler([
      {
        id: inboxId,
        name: WEBHOOK_QUEUE,
        state: 'active',
        data: { inboxId },
        retryCount,
        retryLimit,
        signal: new AbortController().signal,
      },
    ]);
  return {
    lines,
    inboxId,
    attempt,
    metrics: () => queue.observability.registry.metrics(),
    stop: () => queue.stop(),
  };
}

test('a webhook failure logs its fixed kind at warn while retries remain and at error on the last attempt (#794)', async () => {
  const shopId = randomUUID();
  const target = { shopId, installationGeneration: '3', orderId: 'gid://shopify/Order/1002' };
  const { lines, inboxId, attempt, stop } = await webhookWorker(async () => {
    throw new WorkerTargetFailure(
      target,
      new ShopifyOrderReadError('order_changed'),
      'PURCHASE_RECONCILIATION_UNAVAILABLE',
    );
  });
  for (const retryCount of [0, QUEUE_POLICY.retryLimit]) {
    await assert.rejects(attempt(retryCount), (error: Error) => {
      assert.equal(error.message, 'Webhook processing failed');
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  const failure = {
    event: 'webhook_process_failed',
    inboxId,
    shopId,
    installationGeneration: '3',
    errorClass: 'ProcessingError',
    failureKind: 'order_read.order_changed',
  };
  assert.deepEqual(lines, [
    { level: 40, ...failure, attempt: 0 },
    { level: 50, ...failure, attempt: QUEUE_POLICY.retryLimit },
  ]);
  await stop();
});

test('a webhook that is given up names its inbox message, which leads to its store', async () => {
  for (const [outcome, errorClass] of [
    ['expired', 'TransientPayloadExpired'],
    ['exhausted', 'WebhookQueueExhausted'],
  ] as const) {
    const { lines, inboxId, attempt, stop } = await webhookWorker(async () => outcome);
    await attempt(0);
    assert.deepEqual(lines, [{ level: 50, event: 'webhook_process_failed', inboxId, errorClass }]);
    await stop();
  }
});

test('the last queue attempt hands a receipt with attempts left to the recovery pass: the job completes and logs a warning (#794)', async () => {
  const shopId = randomUUID();
  const target = { shopId, installationGeneration: '3', orderId: 'gid://shopify/Order/1002' };
  const { lines, inboxId, attempt, metrics, stop } = await webhookWorker(async () => {
    throw new PurchaseReceiptFailure(
      target,
      new ShopifyOrderReadError('order_changed'),
      'PURCHASE_RECONCILIATION_UNAVAILABLE',
      { final: false },
    );
  });
  await assert.rejects(attempt(0), /Webhook processing failed/);
  await attempt(QUEUE_POLICY.retryLimit);
  const failure = {
    event: 'webhook_process_failed',
    inboxId,
    shopId,
    installationGeneration: '3',
    errorClass: 'ProcessingError',
    failureKind: 'order_read.order_changed',
  };
  assert.deepEqual(lines, [
    { level: 40, ...failure, attempt: 0 },
    { level: 40, ...failure, attempt: QUEUE_POLICY.retryLimit },
  ]);
  const counted = await metrics();
  assert.match(counted, /insignia_inbox_processing_total\{outcome="failure"\} 1/);
  assert.match(counted, /insignia_inbox_processing_total\{outcome="deferred"\} 1/);
  assert.doesNotMatch(counted, /insignia_queue_attempt_total\{outcome="failure"\}/);
  await stop();
});

test('the last queue attempt of an exhausted receipt keeps the final failure: the job fails and logs an error (#794)', async () => {
  const shopId = randomUUID();
  const target = { shopId, installationGeneration: '3', orderId: 'gid://shopify/Order/1002' };
  const { lines, inboxId, attempt, metrics, stop } = await webhookWorker(async () => {
    throw new PurchaseReceiptFailure(
      target,
      new ShopifyOrderReadError('order_changed'),
      'PURCHASE_RECONCILIATION_UNAVAILABLE',
      { final: true },
    );
  });
  await assert.rejects(attempt(QUEUE_POLICY.retryLimit), /Webhook processing failed/);
  assert.deepEqual(lines, [
    {
      level: 50,
      event: 'webhook_process_failed',
      inboxId,
      shopId,
      installationGeneration: '3',
      errorClass: 'ProcessingError',
      failureKind: 'order_read.order_changed',
      attempt: QUEUE_POLICY.retryLimit,
    },
  ]);
  const counted = await metrics();
  assert.match(counted, /insignia_inbox_processing_total\{outcome="failure"\} 1/);
  assert.match(counted, /insignia_queue_attempt_total\{outcome="failure"\} 1/);
  await stop();
});

test("only the job's own last attempt hands a receipt over, whatever its stored retry limit (#903)", async () => {
  const shopId = randomUUID();
  const target = { shopId, installationGeneration: '3', orderId: 'gid://shopify/Order/1002' };
  const { lines, attempt, metrics, stop } = await webhookWorker(async () => {
    throw new PurchaseReceiptFailure(
      target,
      new ShopifyOrderReadError('order_changed'),
      'PURCHASE_RECONCILIATION_UNAVAILABLE',
      { final: false },
    );
  });
  await assert.rejects(attempt(QUEUE_POLICY.retryLimit - 1), /Webhook processing failed/);
  await attempt(QUEUE_POLICY.retryLimit);
  const stored = QUEUE_POLICY.retryLimit + 2;
  await assert.rejects(attempt(QUEUE_POLICY.retryLimit, stored), /Webhook processing failed/);
  await assert.rejects(attempt(stored - 1, stored), /Webhook processing failed/);
  await attempt(stored, stored);
  const shorter = QUEUE_POLICY.retryLimit - 1;
  await attempt(shorter, shorter);
  assert.deepEqual(
    lines.map((line) => [line.level, line.attempt]),
    [
      [40, QUEUE_POLICY.retryLimit - 1],
      [40, QUEUE_POLICY.retryLimit],
      [40, QUEUE_POLICY.retryLimit],
      [40, stored - 1],
      [40, stored],
      [40, shorter],
    ],
  );
  const counted = await metrics();
  assert.match(counted, /insignia_inbox_processing_total\{outcome="failure"\} 3/);
  assert.match(counted, /insignia_inbox_processing_total\{outcome="deferred"\} 3/);
  assert.match(counted, /insignia_queue_attempt_total\{outcome="retry"\} 3/);
  assert.doesNotMatch(counted, /insignia_queue_attempt_total\{outcome="failure"\}/);
  await stop();
});

test("a receipt's own last attempt logs an error on any queue attempt; the job still retries (#903)", async () => {
  const shopId = randomUUID();
  const target = { shopId, installationGeneration: '3', orderId: 'gid://shopify/Order/1002' };
  let final = true;
  const { lines, inboxId, attempt, metrics, stop } = await webhookWorker(async () => {
    throw new PurchaseReceiptFailure(
      target,
      new ShopifyOrderReadError('order_changed'),
      'PURCHASE_RECONCILIATION_UNAVAILABLE',
      { final },
    );
  });
  await assert.rejects(attempt(0), /Webhook processing failed/);
  final = false;
  await assert.rejects(attempt(0), /Webhook processing failed/);
  const failure = {
    event: 'webhook_process_failed',
    inboxId,
    shopId,
    installationGeneration: '3',
    errorClass: 'ProcessingError',
    failureKind: 'order_read.order_changed',
    attempt: 0,
  };
  assert.deepEqual(lines, [
    { level: 50, ...failure },
    { level: 40, ...failure },
  ]);
  assert.match(await metrics(), /insignia_queue_attempt_total\{outcome="retry"\} 2/);
  await stop();
});

test('a webhook failure from durable state names its fixed code; an unclassified one only its own-code site', async () => {
  const errors = [
    new PurchaseStateError('CONFLICT'),
    new Error('order gid://shopify/Order/1002 of shop.myshopify.com'),
  ];
  const { lines, attempt, stop } = await webhookWorker(async () => {
    throw errors.shift();
  });
  await assert.rejects(attempt(1));
  await assert.rejects(attempt(2));
  assert.equal(lines[0]?.failureKind, 'purchase_state.conflict');
  assert.equal(lines[1]?.failureKind, 'unexpected.error');
  assert.match(String(lines[1]?.errorSite), /^apps\/worker\/test\/queue\.test\.mts:[0-9]+$/);
  assert.doesNotMatch(JSON.stringify(lines), /myshopify|Order\/1002/);
  await stop();
});

test('a deferred webhook attempt is logged as deferred, not as processed', async () => {
  const { lines, inboxId, attempt, stop } = await webhookWorker(async () => 'deferred');
  await attempt(1);
  assert.deepEqual(lines, [{ level: 30, event: 'webhook_process_deferred', inboxId, attempt: 1 }]);
  await stop();
});

test('invalid job body and identity fail closed without invoking application', async () => {
  const boss = fakeBoss();
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss, credentialKeysReady: true });
  let invoked = false;
  await queue.start();
  await queue.work({
    async processInbox() {
      invoked = true;
      return undefined;
    },
    async refreshCredential() {
      invoked = true;
      return undefined;
    },
  });
  const handler = required(boss.workers.get(WEBHOOK_QUEUE));
  const id = randomUUID();
  await assert.rejects(
    handler([
      {
        id,
        name: WEBHOOK_QUEUE,
        state: 'active',
        data: { inboxId: randomUUID(), token: 'secret' },
        retryCount: 0,
        retryLimit: 5,
        signal: new AbortController().signal,
      },
    ]),
    /Webhook processing failed/,
  );
  assert.equal(invoked, false);
});

test('enabled worker refuses missing credential-key configuration and stays not ready', async () => {
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss: fakeBoss() });
  await queue.start();
  assert.equal(queue.durableReady, false);
  await assert.rejects(
    queue.work({
      async processInbox() {
        return undefined;
      },
      async refreshCredential() {
        return undefined;
      },
    }),
    /Credential wrapping keys not configured/,
  );
  await queue.stop();
});

test('refresh claim contention is retried rather than silently completing its job', async () => {
  const boss = fakeBoss();
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss, credentialKeysReady: true });
  await queue.start();
  await queue.work({
    async processInbox() {
      return undefined;
    },
    async refreshCredential() {
      return 'contention';
    },
  });
  const jobId = randomUUID();
  const shopId = randomUUID();
  const handler = required(boss.workers.get(REFRESH_QUEUE));
  await assert.rejects(
    handler([
      {
        id: jobId,
        name: REFRESH_QUEUE,
        state: 'active',
        data: { shopId, installationGeneration: 2 },
        retryCount: 0,
        retryLimit: 5,
        signal: new AbortController().signal,
      },
    ]),
    /Refresh claim contention/,
  );
  const metrics = await queue.observability.registry.metrics();
  assert.match(metrics, /insignia_refresh_claim_contention_total 1/);
  assert.match(metrics, /insignia_queue_attempt_total\{outcome="retry"\} 1/);
  await queue.stop();
});

test('queue policy drift, missing queue and wrong schema fail startup; later drift fails readiness', async () => {
  for (const replacement of [null, { retryLimit: 99 }]) {
    const boss = fakeBoss();
    const original = boss.getQueue;
    boss.getQueue = async (name) => (replacement === null ? null : { ...(await original(name)), ...replacement });
    const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss });
    await assert.rejects(queue.start(), /queue/);
    assert.equal(queue.durableReady, false);
  }
  const boss = fakeBoss();
  boss.schemaVersion = async () => 42;
  await assert.rejects(createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss }).start(), /version differs/);
  boss.schemaVersion = async () => 49;
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss, credentialKeysReady: true });
  await queue.start();
  await queue.work({
    async processInbox() {
      return undefined;
    },
    async refreshCredential() {
      return undefined;
    },
  });
  assert.equal(await queue.checkDurableReady(), true);
  boss.getQueue = async () => null;
  assert.equal(await queue.checkDurableReady(), false);
  await queue.stop();
});

test('a successful queue probe becomes unready when work stops during it', { timeout: 5_000 }, async () => {
  const boss = fakeBoss();
  const queue = createPgBossRuntime({ webhookHandoff: queueBoundaryHandoff, boss, credentialKeysReady: true });
  await queue.start();
  await queue.work({
    async processInbox() {
      return undefined;
    },
    async refreshCredential() {
      return undefined;
    },
  });
  const probeStarted = barrier();
  const schemaVersion = barrier<number>();
  boss.schemaVersion = () => {
    probeStarted.release();
    return schemaVersion.reached;
  };
  const probe = queue.checkDurableReady();
  try {
    await probeStarted.reached;
    await queue.stopWork();
    assert.equal(queue.durableReady, false);
    schemaVersion.release(49);
    assert.equal(await probe, false);
  } finally {
    schemaVersion.release(49);
    await probe;
    await queue.stop();
  }
});
