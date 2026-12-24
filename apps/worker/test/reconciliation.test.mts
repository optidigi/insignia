import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import type { RuntimeErrorClass, RuntimeEvent, RuntimeLogDetails } from '@insignia/observability';
import { createObservability } from '@insignia/observability';
import { createHeldRowReporter } from '../dist/held-rows.js';
import { createWorkerReconciliation } from '../dist/reconciliation.js';
import type { PgBossRuntime } from '../dist/runtime.js';
import { durableCoreFixture } from './support/durable-core-fixture.mts';
import { queueFixture } from './support/queue-fixture.mts';

test('buyer payload expiry runs independently when artwork erasure fails', async () => {
  const input = fixture();
  let erased = 0;
  input.core.buyers.cleanupDue = async (limit) => {
    assert.equal(limit, 100);
    erased++;
    return 0;
  };
  input.artwork.cleanup = async () => {
    throw new Error('storage unavailable');
  };
  await createWorkerReconciliation(input).runOnce();
  assert.equal(erased, 1);
});

test('outbox payload expiry runs every pass in batches of 100 and a failure is reported without blocking later work (#963)', async () => {
  const input = fixture();
  input.queue.removeExpiredWebhookJob = async () => true;
  const limits: number[] = [];
  input.core.outbox.eraseExpiredPayloads = async (limit) => {
    limits.push(limit);
    return 3;
  };
  const maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  await maintenance.runOnce();
  assert.deepEqual(limits, [100, 100]);
  input.core.outbox.eraseExpiredPayloads = async () => {
    throw new Error('synthetic failure');
  };
  input.seen.length = 0;
  await maintenance.runOnce();
  assert.ok(input.seen.includes('shop-privacy-finalization'));
  assert.deepEqual(
    input.errors.map((entry) => entry.metadata?.errorClass),
    ['OUTBOX_PAYLOAD_EXPIRY_UNAVAILABLE'],
  );
  await maintenance.stop();
});

test('erasing order designs does not depend on releasing the files of uninstalled shops', async () => {
  const input = fixture();
  input.queue.removeExpiredWebhookJob = async () => true;
  let erased = 0;
  input.core.purchases.cleanupDue = async () => ++erased;
  input.core.purchases.releaseEndedFiles = async () => {
    throw new Error('statement timeout');
  };
  const maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  await maintenance.runOnce();
  assert.equal(erased, 2);
  assert.deepEqual(
    [...new Set(input.errors.map((entry) => entry.metadata?.errorClass))],
    ['ORDER_FILE_RELEASE_UNAVAILABLE'],
  );
  await maintenance.stop();
});

type Input = Parameters<typeof createWorkerReconciliation>[0];
function fixture(): Omit<Input, 'queue'> & {
  queue: { -readonly [K in keyof PgBossRuntime]: PgBossRuntime[K] };
  artwork: NonNullable<Input['artwork']>;
  seen: string[];
  errors: { event: RuntimeEvent; metadata?: RuntimeLogDetails }[];
} {
  const seen: string[] = [],
    errors: { event: RuntimeEvent; metadata?: RuntimeLogDetails }[] = [];
  const core = durableCoreFixture({
    signingKeys: {
      async destroyExpired() {
        return 0;
      },
    },
    buyers: {
      async cleanupDue() {
        return 0;
      },
    },
    purchases: {
      async cleanupDue() {
        return 0;
      },
      async releaseEndedFiles() {
        return false;
      },
    },
    outbox: {
      async eraseExpiredPayloads() {
        return 0;
      },
    },
    livePrices: {
      async settleDue() {
        return 0;
      },
    },
    uninstallLifecycle: {
      async coverGenericCleanup() {
        return 0;
      },
    },
    uninstallPrivacy: {
      async recoverPending() {
        return 0;
      },
      async status() {
        return {
          blockedReceiptCount: 0,
          legacyScopeReceiptCount: 0,
          recoveryDecisionCount: 0,
          activeGenerationHoldCount: 0,
          unrecoveredBlockedReceiptCount: 0,
        };
      },
    },
    customerPrivacy: {
      async finalizePendingShops() {
        seen.push('shop-privacy-finalization');
        return {};
      },
      async cleanupInboxes() {
        return 0;
      },
      async recoverPending(limit) {
        assert.equal(limit, 100);
        return { recovered: 0, failed: 0, overdue: 0, failures: [] };
      },
      async blockedShopErasureCount() {
        return 0;
      },
    },
    webhooks: {
      async eraseExpiredPayloads(limit) {
        assert.equal(limit, 100);
        seen.push('payload-erasure');
        return {
          erasedIds: [],
          unresolvedExpiredIds: [],
          blockedPrivacyIds: [],
          blockedUninstallIds: [],
          blockedUnknownIds: [],
          blockedUnsupportedIds: [],
          unresolvedExpiredCount: 0,
          blockedPrivacyCount: 0,
          blockedUnknownCount: 0,
          blockedUnsupportedCount: 0,
        };
      },
      async cleanupExpiredQueueJobs(limit, remove) {
        assert.equal(limit, 100);
        await remove('owned-inbox');
        return ['owned-inbox'];
      },
      async selectUninstallRecoveryIds(limit) {
        assert.equal(limit, 100);
        seen.push('uninstall-recovery');
        return ['pending-uninstall'];
      },
    },
  });
  const queue = queueFixture({
    async removeExpiredWebhookJob(): Promise<boolean> {
      seen.push('queue-removal');
      throw new Error('secret endpoint failed');
    },
    async ensureWebhookEnqueued(inboxId) {
      seen.push('uninstall-enqueued');
      return { inboxId, status: 'enqueued' };
    },
    observability: {
      ...createObservability(),
      metrics: { ...createObservability().metrics, queue() {} },
      logger: {
        info() {},
        warn() {},
        error(event, metadata) {
          errors.push({ event, metadata });
        },
      },
    },
  });
  const artwork = {
    async cleanup(limit: number) {
      assert.equal(limit, 20);
      seen.push('artwork-cleanup');
      return 1;
    },
  };
  return { core, queue, artwork, seen, errors };
}

test('privacy cleanup failure cannot suppress ordinary transport retention or independent artwork work', async () => {
  const input = fixture();
  input.core.customerPrivacy.cleanupInboxes = async () => {
    throw new Error('privacy capability unavailable');
  };
  input.queue.removeExpiredWebhookJob = async () => true;
  await createWorkerReconciliation(input).runOnce();
  assert.ok(input.seen.includes('payload-erasure'));
  assert.ok(input.seen.includes('artwork-cleanup'));
  assert.ok(input.seen.includes('shop-privacy-finalization'));
  assert.ok(input.errors.some((entry) => entry.metadata?.errorClass === 'CUSTOMER_PRIVACY_CLEANUP_UNAVAILABLE'));
});

test('privacy receipt recovery runs every pass, logs each failure by class and reports overdue receipts (#863)', async () => {
  const input = fixture();
  let overdue = 2,
    calls = 0,
    failures = 0;
  input.core.customerPrivacy.recoverPending = async (limit) => {
    assert.equal(limit, 100);
    calls++;
    const lock = Object.assign(new Error('could not obtain lock'), { code: '55P03' });
    const invalid = Object.assign(new Error('private payload text'), { code: '22P02' });
    return {
      recovered: 1,
      failed: 2,
      overdue,
      failures: [
        { inboxId: '00000000-0000-4000-8000-000000000001', error: lock },
        { inboxId: '00000000-0000-4000-8000-000000000002', error: invalid },
      ],
    };
  };
  const warnings: unknown[] = [];
  input.queue.observability.logger.warn = (event, metadata) => warnings.push({ event, metadata });
  input.queue.removeExpiredWebhookJob = async () => true;
  input.queue.observability.metrics.queue = (outcome) => {
    if (outcome === 'failure') failures++;
  };
  const maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  assert.equal(calls, 1);
  assert.equal(failures, 1);
  assert.deepEqual(
    input.errors.filter((entry) => entry.metadata?.errorClass === 'PrivacyReceiptUnprocessed'),
    [{ event: 'queue_job_rejected', metadata: { errorClass: 'PrivacyReceiptUnprocessed', count: 2 } }],
  );
  // Each failed receipt logs its id and fixed SQLSTATE class only: a lock wait warns, bad data is an error.
  assert.deepEqual(warnings, [
    {
      event: 'queue_job_rejected',
      metadata: {
        errorClass: 'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE',
        inboxId: '00000000-0000-4000-8000-000000000001',
        failureKind: 'privacy_recovery.lock_unavailable',
      },
    },
  ]);
  assert.deepEqual(
    input.errors.filter((entry) => entry.metadata?.errorClass === 'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE'),
    [
      {
        event: 'queue_job_rejected',
        metadata: {
          errorClass: 'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE',
          inboxId: '00000000-0000-4000-8000-000000000002',
          failureKind: 'privacy_recovery.data_invalid',
        },
      },
    ],
  );
  assert.ok(!JSON.stringify([warnings, input.errors]).includes('private payload text'));
  overdue = 0;
  await maintenance.runOnce();
  assert.equal(calls, 2);
  assert.equal(failures, 2, 'failed receipts count as a queue failure even when none is overdue');
  // A recovery failure is reported under its own class and cannot block later maintenance.
  input.core.customerPrivacy.recoverPending = async () => {
    throw new Error('privacy recovery unavailable');
  };
  input.seen.length = 0;
  await maintenance.runOnce();
  assert.ok(input.seen.includes('payload-erasure'));
  assert.ok(input.seen.includes('shop-privacy-finalization'));
  assert.ok(input.errors.some((entry) => entry.metadata?.errorClass === 'CUSTOMER_PRIVACY_RECOVERY_UNAVAILABLE'));
  await maintenance.stop();
});

test('persistent expired-job removal failure never blocks independent uninstall recovery or artwork erasure', async () => {
  const input = fixture(),
    maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  await maintenance.runOnce();
  assert.deepEqual(input.seen, [
    'payload-erasure',
    'queue-removal',
    'uninstall-recovery',
    'uninstall-enqueued',
    'artwork-cleanup',
    'shop-privacy-finalization',
    'payload-erasure',
    'queue-removal',
    'uninstall-recovery',
    'uninstall-enqueued',
    'artwork-cleanup',
    'shop-privacy-finalization',
  ]);
  assert.deepEqual(input.errors, [
    { event: 'queue_job_rejected', metadata: { errorClass: 'WEBHOOK_RETENTION_UNAVAILABLE' } },
    { event: 'queue_job_rejected', metadata: { errorClass: 'WEBHOOK_RETENTION_UNAVAILABLE' } },
  ]);
  await maintenance.stop();
});

test('uninstall and artwork failures are reported independently and a later pass remains possible', async () => {
  const input = fixture();
  input.queue.removeExpiredWebhookJob = async () => true;
  input.core.webhooks.selectUninstallRecoveryIds = async () => {
    input.seen.push('uninstall-recovery');
    throw new Error('database failure');
  };
  input.artwork.cleanup = async () => {
    input.seen.push('artwork-cleanup');
    throw new Error('private storage path');
  };
  const maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  await maintenance.runOnce();
  assert.deepEqual(input.seen, [
    'payload-erasure',
    'uninstall-recovery',
    'artwork-cleanup',
    'shop-privacy-finalization',
    'payload-erasure',
    'uninstall-recovery',
    'artwork-cleanup',
    'shop-privacy-finalization',
  ]);
  assert.deepEqual(
    input.errors.map((entry) => entry.metadata?.errorClass),
    [
      'UNINSTALL_RECOVERY_UNAVAILABLE',
      'ARTWORK_CLEANUP_UNAVAILABLE',
      'UNINSTALL_RECOVERY_UNAVAILABLE',
      'ARTWORK_CLEANUP_UNAVAILABLE',
    ],
  );
  await maintenance.stop();
});

test('a failed logger cannot suppress unrelated retention work', async () => {
  const input = fixture();
  input.queue.observability.logger.error = () => {
    throw new Error('logger unavailable');
  };
  const maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  assert.ok(input.seen.includes('artwork-cleanup'));
  await maintenance.stop();
});

test('concurrent ticks coalesce and shutdown drains the active operation before further maintenance dispatch', async () => {
  const input = fixture();
  let began: () => void = () => {
    throw new Error('Fixture not started');
  };
  let unblock: () => void = () => {
    throw new Error('Fixture not started');
  };
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const erase = input.core.webhooks.eraseExpiredPayloads;
  input.core.webhooks.eraseExpiredPayloads = async (limit) => {
    began();
    await blocked;
    return erase(limit);
  };
  const maintenance = createWorkerReconciliation(input);
  const first = maintenance.runOnce(),
    second = maintenance.runOnce();
  assert.equal(first, second);
  await started;
  let stopped = false;
  const shutdown = maintenance.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  await maintenance.runOnce();
  unblock();
  await Promise.all([first, second, shutdown]);
  assert.equal(stopped, true);
  assert.deepEqual(input.seen, ['payload-erasure', 'queue-removal']);
  await maintenance.runOnce();
  assert.deepEqual(input.seen, ['payload-erasure', 'queue-removal']);
});

test('purchase discovery and storage failures never suppress purchase private cleanup', async () => {
  const input = fixture();
  let cleaned = 0;
  input.purchases = {
    async recover() {
      throw new Error('provider');
    },
    async discoverChanges() {
      throw new Error('provider');
    },
  };
  input.core.purchases.cleanupDue = async (limit) => {
    assert.equal(limit, 100);
    cleaned++;
    return 0;
  };
  input.artwork.cleanup = async () => {
    throw new Error('private storage');
  };
  await createWorkerReconciliation(input).runOnce();
  assert.equal(cleaned, 1);
  assert.ok(input.errors.some((x) => x.metadata?.errorClass === 'PURCHASE_DISCOVERY_UNAVAILABLE'));
});

test('slow purchase discovery allows another cleanup tick and shutdown drains the purchase pass', async () => {
  const input = fixture();
  let releaseDiscovery = () => {};
  let markStarted = () => {};
  const discovery = new Promise<void>((resolve) => {
    releaseDiscovery = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let discoveries = 0;
  let cleanups = 0;
  input.purchases = {
    async recover() {},
    async discoverChanges() {
      discoveries++;
      markStarted();
      await discovery;
    },
  };
  input.core.purchases.cleanupDue = async () => ++cleanups;
  const worker = createWorkerReconciliation(input);
  const first = worker.runOnce();
  await started;
  let stopped = false;
  let shutdown: Promise<void> | undefined;
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cleanups, 1);
    void worker.runOnce();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cleanups, 2);
    assert.equal(discoveries, 1);
    shutdown = worker.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, false);
    await worker.runOnce();
    assert.equal(cleanups, 2);
  } finally {
    releaseDiscovery();
    await first;
    await (shutdown ?? worker.stop());
  }
  assert.equal(stopped, true);
});

test('signing key destruction runs once per UTC day, logs only a count, and retries a failed day', async () => {
  const input = fixture();
  const infos: { event: RuntimeEvent; metadata?: RuntimeLogDetails }[] = [];
  input.queue.observability = {
    ...input.queue.observability,
    logger: {
      info(event, metadata) {
        infos.push({ event, metadata });
      },
      warn() {},
      error(event, metadata) {
        input.errors.push({ event, metadata });
      },
    },
  };
  let now = Date.parse('2026-11-12T00:05:00.000Z');
  const calls: number[] = [];
  let fail = true;
  const batches = [100, 3, 0];
  const reconciliation = createWorkerReconciliation({
    ...input,
    clock: () => new Date(now),
    signingKeys: {
      async destroyExpired(limit) {
        calls.push(limit ?? -1);
        if (fail) throw new Error('database unavailable');
        return batches.shift() ?? 0;
      },
    },
  });
  await reconciliation.runOnce();
  assert.deepEqual(
    input.errors.filter((entry) => entry.metadata?.errorClass === 'SIGNING_KEY_DESTRUCTION_UNAVAILABLE').length,
    1,
  );
  fail = false;
  await reconciliation.runOnce();
  assert.deepEqual(calls, [100, 100, 100]);
  assert.deepEqual(
    infos.filter((entry) => entry.event === 'signing_key_destruction'),
    [{ event: 'signing_key_destruction', metadata: { count: 103 } }],
  );
  await reconciliation.runOnce();
  assert.equal(calls.length, 3, 'same UTC day is skipped');
  now += 86_400_000;
  await reconciliation.runOnce();
  assert.equal(calls.length, 4, 'next UTC day runs again (idempotent: zero destroyed)');
  assert.deepEqual(infos.at(-1), { event: 'signing_key_destruction', metadata: { count: 0 } });
});

test('signing key destruction is a known runtime event for the real logger', () => {
  const lines: string[] = [];
  const observability = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    }),
  });
  observability.logger.info('signing_key_destruction', { count: 2 });
  assert.equal(lines.length, 1);
  assert.deepEqual((({ event, count }) => ({ event, count }))(JSON.parse(lines[0] ?? '{}')), {
    event: 'signing_key_destruction',
    count: 2,
  });
});

test('every class reconciliation reports reaches the operator through the real logger', async () => {
  // The worker's own calls are the source of truth: tee each one through the real logger.
  const lines: Record<string, unknown>[] = [];
  const real = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    }),
  });
  const input = fixture();
  const emitted: unknown[] = [];
  input.queue.observability = {
    ...real,
    logger: {
      ...real.logger,
      error(event, metadata) {
        emitted.push(metadata?.errorClass);
        real.logger.error(event, metadata);
      },
    },
  };
  const fail = async (): Promise<never> => {
    throw new Error('synthetic failure');
  };
  // Pass 1: every maintenance operation fails.
  input.core.uninstallPrivacy.recoverPending = fail;
  input.core.customerPrivacy.cleanupInboxes = fail;
  input.core.customerPrivacy.recoverPending = fail;
  input.core.webhooks.eraseExpiredPayloads = fail;
  input.core.webhooks.selectUninstallRecoveryIds = fail;
  input.core.purchases.cleanupDue = fail;
  input.core.purchases.releaseEndedFiles = fail;
  input.core.buyers.cleanupDue = fail;
  input.core.outbox.eraseExpiredPayloads = fail;
  input.artwork.cleanup = fail;
  input.purchases = { recover: fail, discoverChanges: fail };
  input.lifecycle = { runOnce: fail };
  let keysFail = true;
  input.signingKeys = { destroyExpired: async () => (keysFail ? fail() : 0) };
  const maintenance = createWorkerReconciliation(input);
  await maintenance.runOnce();
  // Pass 2: operations complete but report blocked work they cannot resolve.
  const clean = fixture();
  Object.assign(input.core, clean.core);
  input.artwork.cleanup = clean.artwork.cleanup;
  input.purchases = { recover: async () => undefined, discoverChanges: async () => undefined };
  input.lifecycle = { runOnce: async () => {} };
  keysFail = false;
  input.core.uninstallPrivacy.status = async () => ({
    blockedReceiptCount: 0,
    legacyScopeReceiptCount: 0,
    recoveryDecisionCount: 0,
    activeGenerationHoldCount: 1,
    unrecoveredBlockedReceiptCount: 0,
  });
  input.core.customerPrivacy.recoverPending = async () => ({ recovered: 0, failed: 0, overdue: 1, failures: [] });
  const erase = clean.core.webhooks.eraseExpiredPayloads;
  input.core.webhooks.eraseExpiredPayloads = async (limit) => ({
    ...(await erase(limit)),
    unresolvedExpiredCount: 1,
    blockedPrivacyCount: 1,
    blockedUnknownCount: 1,
    blockedUnsupportedCount: 1,
  });
  input.queue.removeExpiredWebhookJob = async () => true;
  input.queue.ensureWebhookEnqueued = fail;
  await maintenance.runOnce();
  await maintenance.stop();

  assert.equal(emitted.length, 21);
  assert.ok(emitted.every((errorClass) => typeof errorClass === 'string'));
  assert.deepEqual(
    lines.filter((line) => line.level === 50).map((line) => [line.event, line.errorClass]),
    emitted.map((errorClass) => ['queue_job_rejected', errorClass]),
  );
});

// Held rows stay held for hours or days: one error line per class per minute (about 4,300 a day in
// production) says nothing new. A class logs when it appears, when its count changes, at most hourly
// while it is unchanged (the two privacy holds: daily at warn, #1032), and once at info when it clears;
// the failure counter still counts every pass.
test('held-row errors log on change and repeat sparingly while unchanged; the failure metric counts every pass', async () => {
  const input = fixture();
  let now = Date.parse('2026-11-24T00:00:00Z');
  input.clock = () => new Date(now);
  input.queue.removeExpiredWebhookJob = async () => true;
  const lines: [string, string, unknown, unknown][] = [];
  let failures = 0;
  input.queue.observability = {
    ...input.queue.observability,
    metrics: {
      ...input.queue.observability.metrics,
      queue(outcome) {
        if (outcome === 'failure') failures++;
      },
    },
    logger: {
      info(event, metadata) {
        if (event.startsWith('queue_job')) lines.push(['info', event, metadata?.errorClass, metadata?.count]);
      },
      warn(event, metadata) {
        if (event.startsWith('queue_job')) lines.push(['warn', event, metadata?.errorClass, metadata?.count]);
      },
      error(event, metadata) {
        if (event.startsWith('queue_job')) lines.push(['error', event, metadata?.errorClass, metadata?.count]);
      },
    },
  };
  let held = 0;
  const erase = input.core.webhooks.eraseExpiredPayloads;
  input.core.webhooks.eraseExpiredPayloads = async (limit) => ({ ...(await erase(limit)), blockedPrivacyCount: held });
  let pending = 0;
  input.core.customerPrivacy.finalizePendingShops = async () => ({ dependency_pending: pending });
  let holds = 0;
  const status = input.core.uninstallPrivacy.status;
  input.core.uninstallPrivacy.status = async () => ({ ...(await status()), activeGenerationHoldCount: holds });
  let enqueue = true;
  input.queue.ensureWebhookEnqueued = async (inboxId) => {
    if (enqueue) throw new Error('queue unavailable');
    return { inboxId, status: 'enqueued' };
  };
  const maintenance = createWorkerReconciliation(input);
  const pass = async (minutes = 1) => {
    now += minutes * 60_000;
    lines.length = 0;
    await maintenance.runOnce();
    return [...lines];
  };

  held = 2;
  pending = 1;
  holds = 3;
  const first = await pass();
  assert.deepEqual(first, [
    ['error', 'queue_job_rejected', 'ShopPrivacyAuthorityRequired', 3],
    ['error', 'queue_job_rejected', 'PrivacyRetentionBlocked', 2],
    ['error', 'queue_job_rejected', 'UninstallRecoveryUnresolved', 1],
    ['error', 'queue_job_rejected', 'SHOP_PRIVACY_DEPENDENCY_PENDING', 1],
  ]);
  assert.equal(failures, 3, 'the metric counts as before (dependency_pending never counted)');
  // Unchanged counts: silent for the rest of the hour, while the metric keeps counting.
  for (let minute = 1; minute < 60; minute++) assert.deepEqual(await pass(), [], `minute ${minute}`);
  assert.equal(failures, 3 * 60);
  assert.deepEqual(await pass(), first.slice(1, 3), 'after an hour the privacy holds stay quiet');
  assert.deepEqual(await pass(23 * 60), [
    ['warn', 'queue_job_rejected', 'ShopPrivacyAuthorityRequired', 3],
    ['error', 'queue_job_rejected', 'PrivacyRetentionBlocked', 2],
    ['error', 'queue_job_rejected', 'UninstallRecoveryUnresolved', 1],
    ['warn', 'queue_job_rejected', 'SHOP_PRIVACY_DEPENDENCY_PENDING', 1],
  ]);
  // A changed count logs at once; the others stay quiet.
  held = 5;
  assert.deepEqual(await pass(), [['error', 'queue_job_rejected', 'PrivacyRetentionBlocked', 5]]);
  // Cleared classes log once at info, then nothing; a class that returns logs immediately.
  held = 0;
  pending = 0;
  holds = 0;
  enqueue = false;
  assert.deepEqual(await pass(), [
    ['info', 'queue_job_rejection_cleared', 'ShopPrivacyAuthorityRequired', undefined],
    ['info', 'queue_job_rejection_cleared', 'PrivacyRetentionBlocked', undefined],
    ['info', 'queue_job_rejection_cleared', 'UninstallRecoveryUnresolved', undefined],
    ['info', 'queue_job_rejection_cleared', 'SHOP_PRIVACY_DEPENDENCY_PENDING', undefined],
  ]);
  assert.deepEqual(await pass(), []);
  held = 5;
  assert.deepEqual(await pass(), [['error', 'queue_job_rejected', 'PrivacyRetentionBlocked', 5]]);
  await maintenance.stop();
});

/** One reporter on a fake clock; `at(hour, count)` returns what that report logged. */
function heldRowLines(errorClass: RuntimeErrorClass) {
  let now = 0;
  const lines: [string, unknown][] = [];
  const log = (level: string) => (_event: RuntimeEvent, details?: RuntimeLogDetails) => {
    lines.push([level, details?.count]);
  };
  const logger = { error: log('error'), warn: log('warn'), info: log('info') };
  const reporter = createHeldRowReporter(() => now);
  return (hour: number, count: number) => {
    now = hour * 3_600_000;
    lines.length = 0;
    reporter.report(logger, errorClass, count);
    return [...lines];
  };
}

test('an unchanged privacy hold repeats once a day at warn; appearing or changing stays an error', () => {
  for (const errorClass of ['ShopPrivacyAuthorityRequired', 'SHOP_PRIVACY_DEPENDENCY_PENDING'] as const) {
    const at = heldRowLines(errorClass);
    assert.deepEqual(at(0, 3), [['error', 3]], errorClass);
    assert.deepEqual(at(1, 3), [], errorClass);
    assert.deepEqual(at(23, 3), [], errorClass);
    assert.deepEqual(at(24, 3), [['warn', 3]], errorClass);
    assert.deepEqual(at(47, 3), [], errorClass);
    assert.deepEqual(at(48, 3), [['warn', 3]], errorClass);
    assert.deepEqual(at(49, 2), [['error', 2]], errorClass);
    assert.deepEqual(at(50, 0), [['info', undefined]], errorClass);
    assert.deepEqual(at(51, 2), [['error', 2]], errorClass);
    // A restarted worker has no memory of the hold.
    assert.deepEqual(heldRowLines(errorClass)(52, 2), [['error', 2]], errorClass);
  }
});

test('an unchanged count of any other held class still repeats hourly at error', () => {
  const at = heldRowLines('PrivacyRetentionBlocked');
  for (const hour of [0, 1, 2, 24]) assert.deepEqual(at(hour, 2), [['error', 2]], `hour ${hour}`);
});

test('a cleared held-row class is a known runtime event for the real logger', () => {
  const lines: Record<string, unknown>[] = [];
  const real = createObservability({
    stream: new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    }),
  });
  real.logger.info('queue_job_rejection_cleared', { errorClass: 'PrivacyRetentionBlocked' });
  assert.deepEqual(
    lines.map((line) => [line.level, line.event, line.errorClass]),
    [[30, 'queue_job_rejection_cleared', 'PrivacyRetentionBlocked']],
  );
});

test('a method price that waited for a publish goes live in every pass, after stopped publishes are undone', async () => {
  const input = fixture();
  const order: string[] = [];
  const maintenance = createWorkerReconciliation({
    ...input,
    publicationAbandonment: { runOnce: async () => order.push('undo') },
    core: {
      ...input.core,
      livePrices: {
        ...input.core.livePrices,
        settleDue: async (limit) => {
          order.push(`prices ${limit}`);
          throw new Error('one product failed');
        },
      },
    },
  });
  await maintenance.runOnce();
  await maintenance.runOnce();
  assert.deepEqual(order, ['undo', 'prices 50', 'undo', 'prices 50']);
  assert.ok(input.errors.some((entry) => entry.metadata?.errorClass === 'WAITING_METHOD_PRICES_UNAVAILABLE'));
  await maintenance.stop();
});
