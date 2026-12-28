export { inspectArtworkPrivately } from './artwork/inspection-client.js';

import { randomUUID } from 'node:crypto';
import type { DurableCore, WebhookQueueHandoffOutcome, WebhookQueueHandoffState } from '@insignia/database';
import { createObservability, type Observability } from '@insignia/observability';
import { type JobWithMetadata, PgBoss } from 'pg-boss';

import { describeWorkerFailure, PurchaseReceiptFailure } from './failure-detail.js';
import {
  assertQueueContract,
  QUEUE_SCHEMA_VERSION,
  REFRESH_QUEUE,
  WEBHOOK_JOB_RETRY_DELAY_SECONDS,
  WEBHOOK_QUEUE,
} from './queue-contract.js';

export { REFRESH_QUEUE, WEBHOOK_QUEUE } from './queue-contract.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Queue payloads are untrusted; the runtime validates them. */
export type QueueJob = Pick<JobWithMetadata<unknown>, 'id' | 'name' | 'data' | 'state'>;
export type QueueAttempt = QueueJob & Pick<JobWithMetadata<unknown>, 'signal' | 'retryCount' | 'retryLimit'>;
export interface QueueAdapter extends Pick<PgBoss, 'stop' | 'send' | 'offWork' | 'schemaVersion'> {
  start(): Promise<unknown>;
  getQueue(name: string): Promise<unknown>;
  deleteJob(name: string, id: string): Promise<unknown>;
  findJobs(name: string, options: { id: string }): Promise<QueueJob[]>;
  work(
    name: string,
    options: { batchSize: 1; includeMetadata: true },
    handler: (jobs: QueueAttempt[]) => Promise<void>,
  ): Promise<string>;
}

export interface JobContext {
  jobId: string;
  attempt: number;
  signal: AbortSignal;
}

export interface WorkerHandlers {
  /**
   * Business effects and completion must commit together. `deferred` leaves the inbox unresolved.
   */
  processInbox(inboxId: string, context: JobContext): Promise<undefined | 'deferred' | 'expired' | 'exhausted'>;
  /** Must durably mark terminal reauthorization before returning reauth_required. */
  refreshCredential(
    shopId: string,
    installationGeneration: number,
    context: JobContext,
  ): Promise<'success' | 'reauth_required' | 'contention' | undefined>;
}

export interface PgBossRuntimeOptions {
  connectionString?: string;
  max?: number;
  /** The worker leaves these out: pg-boss maintenance on that pool has no known upper bound. */
  timeouts?: { connectionTimeoutMillis: number; statement_timeout: number; query_timeout: number };
  schema?: string;
  boss?: QueueAdapter;
  webhookHandoff: Pick<DurableCore['webhooks'], 'withQueueHandoff'>;
  observability?: Observability;
  credentialKeysReady?: boolean;
}

export interface PgBossRuntime {
  start(): Promise<void>;
  ensureWebhookEnqueued(inboxId: string): Promise<{ inboxId: string; status: 'enqueued' | 'already_enqueued' }>;
  removeExpiredWebhookJob(inboxId: string): Promise<boolean>;
  enqueueRefresh(shopId: string, installationGeneration: number): Promise<string>;
  work(handlers: WorkerHandlers): Promise<void>;
  /** Stops consumer intake and drains active jobs while leaving queue operations available. */
  stopWork(): Promise<void>;
  stop(): Promise<void>;
  schemaVersion(): ReturnType<QueueAdapter['schemaVersion']>;
  checkDurableReady(): Promise<boolean>;
  onFault(listener: () => void): void;
  recoverFromFault(): Promise<boolean>;
  readonly durableReady: boolean;
  readonly observability: Observability;
}

function assertUuid(value: string, label: string): void {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error(`Invalid ${label}`);
}

function assertJobPayload(data: unknown, allowed: readonly string[]): asserts data is Record<string, unknown> {
  if (
    data === null ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== allowed.length ||
    Object.keys(data).some((key) => !allowed.includes(key))
  )
    throw new Error('Invalid queue job identity');
}

/** pg-boss owns its schema. Application dbmate migrations must never edit it. */
export function createPgBossRuntime(options: PgBossRuntimeOptions): PgBossRuntime {
  if (!options.boss && !options.connectionString) throw new Error('Missing worker database connection');
  const schema = options.schema ?? 'pgboss';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid queue schema');
  const nativeBoss = options.boss
    ? undefined
    : new PgBoss({
        connectionString: options.connectionString,
        ...(options.max === undefined ? {} : { max: options.max }),
        ...options.timeouts,
        schema,
        migrate: false,
        createSchema: false,
        schedule: false,
        supervise: options.credentialKeysReady === true,
        persistQueueStats: false,
        monitorVacuum: false,
        reindex: false,
        // Restricted clients do not publish their connection or process metadata.
        registerInstance: false,
      });
  function requireAdapter(adapter: QueueAdapter | undefined): QueueAdapter {
    if (!adapter) throw new Error('Missing queue adapter');
    return adapter;
  }
  const boss = requireAdapter(options.boss ?? nativeBoss);
  const observability = options.observability ?? createObservability();
  let started = false;
  let workersStarted = false;
  let stopped = false;
  const workerIds = new Map<string, string>();
  const activeHandlers = new Set<Promise<void>>();
  let workShutdown: Promise<void> | undefined;
  let faulted = false;
  // So a probe that started before a newer fault cannot clear it.
  let faultGeneration = 0;
  const faultListeners: (() => void)[] = [];
  if (nativeBoss)
    nativeBoss.on('error', () => {
      faulted = true;
      faultGeneration++;
      observability.logger.error(workersStarted ? 'worker_queue_fault' : 'worker_start_failed', {
        errorClass: 'QueueRuntimeError',
      });
      for (const listener of faultListeners) listener();
    });

  function requireStarted() {
    if (!started || stopped) throw new Error('Queue runtime is not active');
  }

  async function checkContract() {
    if ((await boss.schemaVersion()) !== QUEUE_SCHEMA_VERSION) throw new Error('pg-boss schema version differs');
    for (const name of [WEBHOOK_QUEUE, REFRESH_QUEUE]) assertQueueContract(name, await boss.getQueue(name));
    if (nativeBoss) {
      // Also detects grants revoked after startup.
      const worker = options.credentialKeysReady === true;
      const { rows } = await nativeBoss.getDb().executeSql(`SELECT ${schema}.job_now(),
        has_table_privilege(current_user, '${schema}.job', 'INSERT') AND has_table_privilege(current_user, '${schema}.job', 'UPDATE') AND
        has_table_privilege(current_user, '${schema}.job_common', 'INSERT') AND has_table_privilege(current_user, '${schema}.job_common', 'UPDATE') AND
        (${
          worker
            ? `has_table_privilege(current_user, '${schema}.job', 'DELETE') AND
          has_table_privilege(current_user, '${schema}.job_common', 'DELETE') AND
          has_column_privilege(current_user, '${schema}.version', 'flow_on', 'UPDATE') AND
          has_column_privilege(current_user, '${schema}.version', 'monitor_backoff_on', 'UPDATE') AND
          has_column_privilege(current_user, '${schema}.queue', 'monitor_on', 'UPDATE') AND
          has_column_privilege(current_user, '${schema}.queue', 'retained_count', 'UPDATE') AND
          has_column_privilege(current_user, '${schema}.queue', 'retained_on', 'UPDATE') AND
          has_table_privilege(current_user, '${schema}.instance', 'DELETE') AND
          has_column_privilege(current_user, '${schema}.instance', 'id', 'UPDATE') AND
          NOT EXISTS (
            SELECT FROM unnest(ARRAY['id', 'started_on', 'stopped_on', 'heartbeat_on', 'heartbeat_seconds']) AS fields(name)
            WHERE NOT has_column_privilege(current_user, '${schema}.instance', fields.name, 'SELECT')
          )`
            : 'true'
        }) AS allowed`);
      if (rows.length !== 1 || rows[0]?.allowed !== true) throw new Error('Queue runtime privileges are incomplete');
    }
  }

  async function start() {
    if (started) return;
    if (stopped) throw new Error('Queue runtime was stopped');
    if (options.credentialKeysReady === false) throw new Error('Credential wrapping keys not configured');
    try {
      await boss.start();
      await checkContract();
      started = true;
      observability.logger.info('worker_started');
    } catch (error) {
      await boss.stop({ graceful: true, timeout: 30_000 }).catch(() => {});
      observability.logger.error('worker_start_failed', { errorClass: 'QueueStartupError' });
      throw error;
    }
  }

  async function ensureWebhookEnqueued(inboxId: string): Promise<{
    inboxId: string;
    status: 'enqueued' | 'already_enqueued';
  }> {
    requireStarted();
    assertUuid(inboxId, 'inbox ID');
    let jobFailed = false;
    async function confirm(state: WebhookQueueHandoffState): Promise<WebhookQueueHandoffOutcome> {
      jobFailed = false;
      let existing = await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
      if (existing.length === 0 && state !== 'confirmed') {
        const sent = await boss.send(
          WEBHOOK_QUEUE,
          { inboxId },
          { id: inboxId, retryDelay: WEBHOOK_JOB_RETRY_DELAY_SECONDS },
        );
        if (sent === inboxId) return 'enqueued';
        if (sent !== null) throw new Error('Queue returned mismatched inbox job ID');
        // A null ACK is not absence: look up the singleton.
        existing = await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
      }
      if (existing.length === 0) return 'missing';
      if (existing.length !== 1 || existing[0]?.id !== inboxId) throw new Error('Queue handoff not confirmed');
      const job = existing[0];
      assertJobPayload(job.data, ['inboxId']);
      if (job.name !== WEBHOOK_QUEUE || job.data.inboxId !== inboxId) throw new Error('Queue job identity mismatch');
      if (job.state === 'failed' || job.state === 'cancelled') {
        jobFailed = true;
        return 'exhausted';
      }
      if (!['created', 'retry', 'active', 'completed'].includes(job.state))
        throw new Error('Queue job is not eligible for acknowledged handoff');
      // pg-boss owns retries. Never reset failed jobs.
      return 'already_enqueued';
    }
    if (!options.webhookHandoff) throw new Error('Durable webhook queue handoff is unavailable');
    const status = await options.webhookHandoff.withQueueHandoff(inboxId, confirm);
    if (status !== 'enqueued' && status !== 'already_enqueued') {
      observability.metrics.queue('failure');
      throw new Error(`Webhook queue handoff ${status}; work remains unresolved`);
    }
    if (status === 'enqueued') observability.logger.info('webhook_enqueued', { inboxId });
    // The order receipt outlasts the failed job: purchase recovery makes the remaining attempts.
    else if (jobFailed) observability.logger.info('webhook_receipt_handed_over', { inboxId });
    return { inboxId, status };
  }

  async function removeExpiredWebhookJob(inboxId: string): Promise<boolean> {
    requireStarted();
    if (options.credentialKeysReady !== true) throw new Error('Webhook cleanup requires worker privileges');
    assertUuid(inboxId, 'inbox ID');
    const existing = await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
    if (existing.length > 1) throw new Error('Queue cleanup identity is ambiguous');
    const job = existing[0];
    if (job) {
      assertJobPayload(job.data, ['inboxId']);
      if (job.id !== inboxId || job.name !== WEBHOOK_QUEUE || job.data.inboxId !== inboxId)
        throw new Error('Queue cleanup identity mismatch');
      // CommandResponse is not a deletion proof; verify absence.
      await boss.deleteJob(WEBHOOK_QUEUE, inboxId);
    }
    return (await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId })).length === 0;
  }

  async function enqueueRefresh(shopId: string, installationGeneration: number): Promise<string> {
    requireStarted();
    assertUuid(shopId, 'shop ID');
    if (!Number.isSafeInteger(installationGeneration) || installationGeneration < 1)
      throw new Error('Invalid installation generation');
    const jobId = randomUUID();
    const sent = await boss.send(REFRESH_QUEUE, { shopId, installationGeneration }, { id: jobId });
    if (sent !== jobId) throw new Error('Credential refresh queue handoff not confirmed');
    return jobId;
  }

  function trackHandler(handler: (jobs: QueueAttempt[]) => Promise<void>) {
    return async (jobs: QueueAttempt[]) => {
      const active = handler(jobs);
      activeHandlers.add(active);
      try {
        await active;
      } finally {
        activeHandlers.delete(active);
      }
    };
  }

  async function work(handlers: WorkerHandlers): Promise<void> {
    requireStarted();
    if (workShutdown) throw new Error('Queue workers are stopping');
    if (options.credentialKeysReady !== true) throw new Error('Credential wrapping keys not configured');
    if (workersStarted) throw new Error('Workers already registered');
    const webhookWorkerId = await boss.work(
      WEBHOOK_QUEUE,
      { batchSize: 1, includeMetadata: true },
      trackHandler(async (jobs) => {
        const job = jobs[0];
        if (!job || jobs.length !== 1) throw new Error('Unexpected webhook job batch');
        try {
          assertUuid(job.id, 'webhook job ID');
          assertJobPayload(job.data, ['inboxId']);
          if (job.data.inboxId !== job.id) throw new Error('Queue job identity mismatch');
          if (job.signal.aborted) throw new Error('Queue job attempt expired');
          const outcome = await handlers.processInbox(job.id, {
            jobId: job.id,
            attempt: job.retryCount,
            signal: job.signal,
          });
          observability.metrics.inbox(
            outcome === 'expired' || outcome === 'exhausted'
              ? 'failure'
              : outcome === 'deferred'
                ? 'deferred'
                : 'success',
          );
          if (outcome === 'expired')
            observability.logger.error('webhook_process_failed', {
              inboxId: job.id,
              errorClass: 'TransientPayloadExpired',
            });
          else if (outcome === 'exhausted')
            observability.logger.error('webhook_process_failed', {
              inboxId: job.id,
              errorClass: 'WebhookQueueExhausted',
            });
          else
            observability.logger.info(outcome === 'deferred' ? 'webhook_process_deferred' : 'webhook_process_ok', {
              inboxId: job.id,
              attempt: job.retryCount,
            });
        } catch (error) {
          const final = job.retryCount >= job.retryLimit;
          if (final && error instanceof PurchaseReceiptFailure && !error.final) {
            // The receipt still has attempts left, so the job completes; purchase recovery makes
            // them.
            observability.metrics.inbox('deferred');
            observability.logger.warn('webhook_process_failed', {
              inboxId: job.id,
              attempt: job.retryCount,
              errorClass: 'ProcessingError',
              ...describeWorkerFailure(error),
            });
            return;
          }
          observability.metrics.inbox('failure');
          observability.metrics.queue(final ? 'failure' : 'retry');
          // Earlier attempts are expected to fail now and then; only a last one that hands nothing
          // over is an error.
          const exhausted = error instanceof PurchaseReceiptFailure && error.final;
          observability.logger[final || exhausted ? 'error' : 'warn']('webhook_process_failed', {
            inboxId: job.id,
            attempt: job.retryCount,
            errorClass: 'ProcessingError',
            ...describeWorkerFailure(error),
          });
          // pg-boss persists thrown errors in job.output, so keep arbitrary payloads out.
          throw new Error('Webhook processing failed');
        }
      }),
    );
    workerIds.set(WEBHOOK_QUEUE, webhookWorkerId);
    try {
      const refreshWorkerId = await boss.work(
        REFRESH_QUEUE,
        { batchSize: 1, includeMetadata: true },
        trackHandler(async (jobs) => {
          const job = jobs[0];
          if (!job || jobs.length !== 1) throw new Error('Unexpected refresh job batch');
          try {
            assertJobPayload(job.data, ['shopId', 'installationGeneration']);
            const shopId = job.data.shopId;
            if (typeof shopId !== 'string') throw new Error('Invalid shop ID');
            assertUuid(shopId, 'shop ID');
            const generation = job.data.installationGeneration;
            if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)
              throw new Error('Invalid installation generation');
            if (job.signal.aborted) throw new Error('Queue job attempt expired');
            const outcome = await handlers.refreshCredential(shopId, generation, {
              jobId: job.id,
              attempt: job.retryCount,
              signal: job.signal,
            });
            if (outcome === 'contention') {
              observability.metrics.refreshContention();
              throw new Error('Refresh claim contention; retry required');
            }
            observability.metrics.refresh(outcome === 'reauth_required' ? 'reauth_required' : 'success');
            observability.logger.info('refresh_process_ok', {
              shopId,
              attempt: job.retryCount,
            });
          } catch (error) {
            observability.metrics.refresh('transient');
            observability.metrics.queue(job.retryCount >= job.retryLimit ? 'failure' : 'retry');
            const failedShop = (job.data as { shopId?: unknown } | null)?.shopId;
            observability.logger.error('refresh_process_failed', {
              ...(typeof failedShop === 'string' ? { shopId: failedShop } : {}),
              attempt: job.retryCount,
              errorClass: 'RefreshError',
            });
            throw error;
          }
        }),
      );
      workerIds.set(REFRESH_QUEUE, refreshWorkerId);
      workersStarted = true;
    } catch (error) {
      await boss.offWork(WEBHOOK_QUEUE, { id: webhookWorkerId, wait: true });
      workerIds.delete(WEBHOOK_QUEUE);
      throw error;
    }
  }

  function stopWork(): Promise<void> {
    // Stop both consumers before waiting. pg-boss 12.42.1 can complete an aborted job if its
    // forced failure write fails. The process deadline leaves a hung attempt for queue expiry.
    workShutdown ??= (async () => {
      await Promise.all([...workerIds].map(([name, id]) => boss.offWork(name, { id, wait: true })));
      // pg-boss may release an expired worker while its callback still uses the application pool.
      await Promise.allSettled(activeHandlers);
    })();
    return workShutdown;
  }

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    try {
      if (started) {
        await stopWork();
        await boss.stop({ graceful: true, timeout: 30_000 });
      }
    } finally {
      started = false;
      workersStarted = false;
      observability.logger.info('worker_stopped');
    }
  }

  function isDurableReady(): boolean {
    return started && workersStarted && !workShutdown && !stopped && !faulted && options.credentialKeysReady === true;
  }

  return {
    start,
    ensureWebhookEnqueued,
    removeExpiredWebhookJob,
    enqueueRefresh,
    work,
    stopWork,
    stop,
    schemaVersion: () => {
      requireStarted();
      return boss.schemaVersion();
    },
    async checkDurableReady() {
      if (!isDurableReady()) return false;
      try {
        await checkContract();
        return isDurableReady();
      } catch {
        return false;
      }
    },
    onFault(listener) {
      faultListeners.push(listener);
    },
    async recoverFromFault() {
      if (!faulted) return true;
      if (!started || stopped) return false;
      const generation = faultGeneration;
      try {
        await checkContract();
      } catch {
        return false;
      }
      if (generation !== faultGeneration || stopped) return false;
      faulted = false;
      observability.logger.info('worker_queue_fault_recovered');
      return true;
    },
    get durableReady() {
      return isDurableReady();
    },
    observability,
  };
}
export { createAutomaticUninstallEnrollment } from './uninstall-enrollment.js';
