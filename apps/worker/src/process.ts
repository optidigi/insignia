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
    const fault = input.queueFault ?? {};
    const probeIntervalMs = fault.probeIntervalMs ?? QUEUE_FAULT_PROBE_INTERVAL_MS;
    // The one shutdown, whether a signal or a lasting fault began it; later callers await the same promise.
    let shutdown: Promise<void> | undefined;
    let supervising = false;
    const superviseFault = () => {
      if (supervising || stopping) return;
      supervising = true;
      void recoverOrExit().then((lasting) => {
        supervising = false;
        if (stopping) return;
        if (lasting) {
          stopping = true;
          shutdown = exitOnFault();
        }
        // A fault raised after the last probe passed, while this supervisor was finishing, starts a new episode.
        else if (!input.queue.durableReady) superviseFault();
      });
    };
    /** Probes one fault episode; true when the fault outlasts its window. Each episode gets the full window. */
    const recoverOrExit = async () => {
      const deadline = Date.now() + (fault.windowMs ?? QUEUE_FAULT_WINDOW_MS);
      while (!stopping) {
        await sleep(Math.min(probeIntervalMs, deadline - Date.now()));
        if (stopping) return false;
        // A probe that hangs (an unreachable host) counts as failed once the window is over.
        if (
          await resolveWithin(
            input.queue.recoverFromFault(),
            Math.max(deadline - Date.now(), probeIntervalMs),
            false,
            true,
          )
        )
          return false;
        if (Date.now() >= deadline) return true;
      }
      return false;
    };
    const exitOnFault = async () => {
      // Stop work first so in-flight jobs finish or are released, then the health server, then the pool.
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
      /** Stops the worker, or waits for the shutdown already under way (a fault exit) to finish. */
      stop() {
        if (!shutdown) {
          stopping = true;
          shutdown = (async () => {
            try {
              await server.close();
            } finally {
              await input.queue.stop();
            }
          })();
        }
        return shutdown;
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

/** pg-boss 12.42 emits `error` for failures it heals itself: a worker's failed fetch (it polls again), a failed
 * maintenance or supervise pass (its timer runs it again) and an idle pool client the server dropped (the pool opens
 * a new one). `useListenNotify` stays off, so there is no LISTEN connection to lose. Exiting on each would churn the
 * worker, so a fault is probed instead. The first probe waits 5 s, long enough for the pool to replace a dropped connection and a
 * worker to poll again; later probes follow at the same interval. A fault still failing its probe after 45 s has
 * outlasted a Postgres restart or failover and is taken as lasting: the worker exits 1 so Docker restarts it. */
const QUEUE_FAULT_PROBE_INTERVAL_MS = 5_000;
const QUEUE_FAULT_WINDOW_MS = 45_000;

/** The supervisor's timers do not keep the process alive on their own. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/** `unref` suits the probe only: a shutdown bound must fire even when nothing else keeps the process alive, or the
 * process could drain and end without its exit code. */
function resolveWithin<T>(promise: Promise<T>, timeoutMs: number, fallback: T, unref = false): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs);
    if (unref) timer.unref();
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

/** What main.ts owns beyond the queue: the reconciliation passes on their timer, and the pool they use. A signal and a
 * lasting queue fault release them in one order, the passes before the pool, and each step runs once: a signal that
 * arrives during a fault exit waits for it and cannot close the pool a second time. */
export function createWorkerResources(input: { closePool: () => Promise<unknown> }) {
  let stopRunningPasses: (() => Promise<unknown>) | undefined;
  let passesStopped: Promise<void> | undefined;
  let released: Promise<void> | undefined;
  const stopPasses = () =>
    (passesStopped ??= (async () => {
      await stopRunningPasses?.();
    })());
  return {
    /** Registers how to stop the passes once they run; passes that start after release are stopped at once. */
    attachPasses(stop: () => Promise<unknown>) {
      stopRunningPasses = stop;
      if (passesStopped) void stop();
    },
    stopPasses,
    release: () =>
      (released ??= (async () => {
        try {
          await stopPasses();
        } finally {
          await input.closePool();
        }
      })()),
  };
}
