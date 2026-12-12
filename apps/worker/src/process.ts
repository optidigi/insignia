import { createWorkerHealthServer } from './health.js';
import type { PgBossRuntime, WorkerHandlers } from './runtime.js';

/** Injectable composition: the server integrator supplies the scoped durable handlers. */
export async function startWorkerProcess(input: {
  queue: PgBossRuntime;
  handlers: WorkerHandlers;
  port: number;
  /** Defaults to loopback; see resolveWorkerHealthHost. */
  host?: '127.0.0.1' | '0.0.0.0';
  artworkReadiness?: () => { ready: boolean };
  /** Bound on stopping the queue after a failed start or a lasting fault; past it the process still exits. */
  stopTimeoutMs?: number;
  /** A queue fault after start that outlasts its recovery window ends the process; see QUEUE_FAULT_WINDOW_MS. */
  queueFault?: QueueFaultExit;
}) {
  let stopping = false;
  const server = createWorkerHealthServer({
    observability: input.queue.observability,
    isDurableReady: () => !stopping && input.queue.durableReady,
    probeDurableReady: () => (stopping ? Promise.resolve(false) : input.queue.checkDurableReady()),
    artworkReadiness: input.artworkReadiness,
  });
  try {
    await input.queue.start();
    await input.queue.work(input.handlers);
    // pg-boss reports a dropped connection as an 'error' event, which faults the queue for good. One raised while
    // starting (e.g. Postgres recreated mid-start) leaves start and work resolved but the worker never ready (#917).
    if (!input.queue.durableReady) throw new Error('Queue faulted during start');
    const url = await server.listen(input.port, input.host);
    let supervising = false;
    const superviseFault = () => {
      if (supervising || stopping) return;
      supervising = true;
      void recoverOrExit().finally(() => {
        supervising = false;
      });
    };
    const fault = input.queueFault ?? {};
    const probeIntervalMs = fault.probeIntervalMs ?? QUEUE_FAULT_PROBE_INTERVAL_MS;
    const recoverOrExit = async () => {
      const deadline = Date.now() + (fault.windowMs ?? QUEUE_FAULT_WINDOW_MS);
      while (!stopping) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(probeIntervalMs, deadline - Date.now())));
        if (stopping) return;
        // A probe that hangs (an unreachable host) counts as failed once the window is over.
        if (
          await resolveWithin(input.queue.recoverFromFault(), Math.max(deadline - Date.now(), probeIntervalMs), false)
        )
          return;
        if (Date.now() >= deadline) break;
      }
      if (stopping) return;
      // Stop work first so in-flight jobs finish or are released, then the health server, then the pool.
      stopping = true;
      input.queue.observability.logger.error('worker_queue_fault_exit', { errorClass: 'QueueRuntimeError' });
      await settleWithin(input.queue.stop(), input.stopTimeoutMs ?? FAILED_START_STOP_TIMEOUT_MS);
      await settleWithin(server.close(), HEALTH_CLOSE_TIMEOUT_MS);
      await settleWithin(fault.cleanup?.() ?? Promise.resolve(), fault.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS);
      (fault.exit ?? process.exit)(1);
    };
    input.queue.onFault(superviseFault);
    // A fault raised between the start check and the listener is not missed.
    if (!input.queue.durableReady) superviseFault();
    return {
      url,
      get durableReady() {
        return !stopping && input.queue.durableReady;
      },
      async stop() {
        if (stopping) return;
        stopping = true;
        try {
          await server.close();
        } finally {
          await input.queue.stop();
        }
      },
    };
  } catch (error) {
    stopping = true;
    await settleWithin(
      Promise.allSettled([server.close(), input.queue.stop()]),
      input.stopTimeoutMs ?? FAILED_START_STOP_TIMEOUT_MS,
    );
    throw error;
  }
}

export interface QueueFaultExit {
  /** Closes what the queue does not own (the DB pool), within `cleanupTimeoutMs`. */
  cleanup?: () => Promise<unknown>;
  cleanupTimeoutMs?: number;
  /** Test seams; production uses process.exit and the constants below. */
  exit?: (code: number) => void;
  probeIntervalMs?: number;
  windowMs?: number;
}

/** Above pg-boss's own 30 s graceful stop, so a slow but working stop still completes. */
const FAILED_START_STOP_TIMEOUT_MS = 35_000;
const HEALTH_CLOSE_TIMEOUT_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 10_000;

/** pg-boss 12.40 emits `error` for failures it heals itself: a worker's failed fetch (it polls again), a failed
 * maintenance or supervise pass (its timer runs it again), an idle pool client the server dropped (the pool opens a
 * new one) and a lost LISTEN connection (it reconnects after 1-30 s). Exiting on each would churn the worker, so a
 * fault is probed instead. The first probe waits 5 s, long enough for the pool to replace a dropped connection and a
 * worker to poll again; later probes follow at the same interval. A fault still failing its probe after 45 s has
 * outlasted a Postgres restart or failover and is taken as lasting: the worker exits 1 so Docker restarts it. */
const QUEUE_FAULT_PROBE_INTERVAL_MS = 5_000;
const QUEUE_FAULT_WINDOW_MS = 45_000;

function resolveWithin<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return resolveWithin(
    promise.then(() => undefined),
    timeoutMs,
    undefined,
  );
}

/** A failed start ends the process non-zero, so the container restart policy retries it; a hung close of the
 * remaining connections cannot keep it alive past `timeoutMs`. */
export async function exitAfterFailedStart(
  error: unknown,
  input: { cleanup: () => Promise<unknown>; timeoutMs?: number; exit?: (code: number) => void },
): Promise<never> {
  process.exitCode = 1;
  console.error(error);
  await settleWithin(input.cleanup(), input.timeoutMs ?? CLEANUP_TIMEOUT_MS);
  (input.exit ?? process.exit)(1);
  // Only an injected exit returns; nothing after a failed start may continue.
  throw error;
}
