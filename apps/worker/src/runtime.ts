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
/** Queue boundary carries untrusted payloads; the runtime validates them before use.
 * SDK-only metadata stays in pg-boss rather than becoming an application contract. */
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
  /** Qualified business effects and completion must commit together. Deferred
   * transport settlement leaves the durable inbox unresolved, never processed. */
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
  /** Owner-specific queue pool budget; omitted producers retain pg-boss defaults. */
  max?: number;
  /** Queue pool limits. The web bounds its handoff with them; the worker leaves them out, because pg-boss
   * maintenance on that pool has no known upper bound. */
  timeouts?: { connectionTimeoutMillis: number; statement_timeout: number; query_timeout: number };
  schema?: string;
  /** Test seam. Production constructs its own pg-boss instance. */
  boss?: QueueAdapter;
  webhookHandoff: Pick<DurableCore['webhooks'], 'withQueueHandoff'>;
  observability?: Observability;
  /** Validated by the server composition from the credential wrapping-key ring. */
  credentialKeysReady?: boolean;
}

export interface PgBossRuntime {
  start(): Promise<void>;
  ensureWebhookEnqueued(inboxId: string): Promise<{ inboxId: string; status: 'enqueued' | 'already_enqueued' }>;
  removeExpiredWebhookJob(inboxId: string): Promise<boolean>;
  enqueueRefresh(shopId: string, installationGeneration: number): Promise<string>;
  work(handlers: WorkerHandlers): Promise<void>;
  stop(): Promise<void>;
  schemaVersion(): ReturnType<QueueAdapter['schemaVersion']>;
  checkDurableReady(): Promise<boolean>;
  /** Called on each pg-boss `error` after which the queue counts as faulted. */
  onFault(listener: () => void): void;
  /** Probes a faulted queue and clears the fault if the probe passes with no newer fault meanwhile. */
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
        // pg-boss passes every connection option on to its pg.Pool.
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
  let faulted = false;
  // Bumped on each fault so a probe that started before a newer fault cannot clear it.
  let faultGeneration = 0;
  const faultListeners: (() => void)[] = [];
  if (nativeBoss)
    nativeBoss.on('error', () => {
      faulted = true;
      faultGeneration++;
      // A fault while starting fails the start; one after it is supervised (see startWorkerProcess).
      observability.logger.error(workersStarted ? 'worker_queue_fault' : 'worker_start_failed', {
        errorClass: 'QueueRuntimeError',
      });
      for (const listener of faultListeners) listener();
    });
  const workerIds: { name: string; id: string }[] = [];

  function requireStarted() {
    if (!started || stopped) throw new Error('Queue runtime is not active');
  }

  async function checkContract() {
    if ((await boss.schemaVersion()) !== QUEUE_SCHEMA_VERSION) throw new Error('pg-boss schema version differs');
    for (const name of [WEBHOOK_QUEUE, REFRESH_QUEUE]) assertQueueContract(name, await boss.getQueue(name));
    if (nativeBoss) {
      // Read-only privilege/clock probes also detect revoked grants after startup.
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
    let undispatched: unknown;
    async function confirm(state: WebhookQueueHandoffState): Promise<WebhookQueueHandoffOutcome> {
      jobFailed = false;
      let existing: Awaited<ReturnType<typeof boss.findJobs>>;
      try {
        existing = await boss.findJobs(WEBHOOK_QUEUE, { id: inboxId });
      } catch (error) {
        if (state !== 'unconfirmed') throw error;
        undispatched = error;
        return 'undispatched';
      }
      if (existing.length === 0 && state === 'unconfirmed') {
        let sent: string | null;
        try {
          sent = await boss.send(
            WEBHOOK_QUEUE,
            { inboxId },
            { id: inboxId, retryDelay: WEBHOOK_JOB_RETRY_DELAY_SECONDS },
          );
        } catch (error) {
          // PostgreSQL cancelled the single insert, so it wrote no job. Any other failure leaves the send unknown.
          if ((error as { code?: unknown } | null)?.code !== '57014') throw error;
          undispatched = error;
          return 'undispatched';
        }
        if (sent === inboxId) return 'enqueued';
        if (sent !== null) throw new Error('Queue returned mismatched inbox job ID');
        // A null ACK is not absence: resolve the pinned exact singleton.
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
      // pg-boss owns automatic retryCount/retryLimit. Never reset failed jobs.
      return 'already_enqueued';
    }
    if (!options.webhookHandoff) throw new Error('Durable webhook queue handoff is unavailable');
    const status = await options.webhookHandoff.withQueueHandoff(inboxId, confirm);
    if (status === 'undispatched') throw undispatched;
    if (status !== 'enqueued' && status !== 'already_enqueued') {
      observability.metrics.queue('failure');
      throw new Error(`Webhook queue handoff ${status}; work remains unresolved`);
    }
    if (status === 'enqueued') observability.logger.info('webhook_enqueued', { inboxId });
    // The job failed, but its order receipt outlasts it: the purchase recovery pass makes the remaining
    // attempts, or the attempt in flight ends the receipt (#903, #910).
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
      // Pinned CommandResponse is not a deletion proof; verify exact absence.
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

  async function work(handlers: WorkerHandlers): Promise<void> {
    requireStarted();
    if (options.credentialKeysReady !== true) throw new Error('Credential wrapping keys not configured');
    if (workersStarted) throw new Error('Workers already registered');
    const webhookWorkerId = await boss.work(
      WEBHOOK_QUEUE,
      { batchSize: 1, includeMetadata: true },
      async (jobs: QueueAttempt[]) => {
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
            observability.logger.error('webhook_process_failed', { errorClass: 'TransientPayloadExpired' });
          else if (outcome === 'exhausted')
            observability.logger.error('webhook_process_failed', { errorClass: 'WebhookQueueExhausted' });
          else
            observability.logger.info(outcome === 'deferred' ? 'webhook_process_deferred' : 'webhook_process_ok', {
              inboxId: job.id,
              attempt: job.retryCount,
            });
        } catch (error) {
          const final = job.retryCount >= job.retryLimit;
          if (final && error instanceof PurchaseReceiptFailure && !error.final) {
            // #794: the failure is recorded on the receipt, which still has attempts left. The purchase
            // recovery pass makes them, so the job completes, as a deferred attempt does. (A failed job would
            // not drop the receipt either: a duplicate delivery's handoff leaves it to the recovery pass, #903.)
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
          // An attempt with retries left is expected to fail now and then: e.g. Shopify changes an order
          // while it is read (`order_read.order_changed`, #794), and a later attempt (a queue retry or the
          // purchase recovery pass) reads it afresh. Only the last queue attempt logs an error, and not when it
          // hands an order receipt with attempts left to the recovery pass (above). A receipt's own last
          // attempt is an error on any queue attempt: nothing retries the receipt after it (#903).
          const exhausted = error instanceof PurchaseReceiptFailure && error.final;
          observability.logger[final || exhausted ? 'error' : 'warn']('webhook_process_failed', {
            inboxId: job.id,
            attempt: job.retryCount,
            errorClass: 'ProcessingError',
            ...describeWorkerFailure(error),
          });
          // pg-boss persists serialized thrown errors in job.output on retries
          // and terminal failures. Keep that copy free of arbitrary payloads.
          throw new Error('Webhook processing failed');
        }
      },
    );
    workerIds.push({ name: WEBHOOK_QUEUE, id: webhookWorkerId });
    try {
      const refreshWorkerId = await boss.work(
        REFRESH_QUEUE,
        { batchSize: 1, includeMetadata: true },
        async (jobs: QueueAttempt[]) => {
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
            observability.logger.error('refresh_process_failed', {
              attempt: job.retryCount,
              errorClass: 'RefreshError',
            });
            throw error;
          }
        },
      );
      workerIds.push({ name: REFRESH_QUEUE, id: refreshWorkerId });
      workersStarted = true;
    } catch (error) {
      await boss.offWork(WEBHOOK_QUEUE, { id: webhookWorkerId, wait: true });
      workerIds.length = 0;
      throw error;
    }
  }

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    try {
      for (const worker of workerIds) await boss.offWork(worker.name, { id: worker.id, wait: true });
    } finally {
      if (started) await boss.stop({ graceful: true, timeout: 30_000 });
      started = false;
      workersStarted = false;
      observability.logger.info('worker_stopped');
    }
  }

  return {
    start,
    ensureWebhookEnqueued,
    removeExpiredWebhookJob,
    enqueueRefresh,
    work,
    stop,
    schemaVersion: () => {
      requireStarted();
      return boss.schemaVersion();
    },
    async checkDurableReady() {
      if (!started || !workersStarted || stopped || faulted || options.credentialKeysReady !== true) return false;
      try {
        await checkContract();
        return true;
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
      return started && workersStarted && !stopped && !faulted && options.credentialKeysReady === true;
    },
    observability,
  };
}
export { createAutomaticUninstallEnrollment } from './uninstall-enrollment.js';
