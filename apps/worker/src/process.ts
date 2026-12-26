import { createWorkerHealthServer } from './health.js';
import type { PgBossRuntime, WorkerHandlers } from './runtime.js';

export async function startWorkerProcess(input: {
  queue: PgBossRuntime;
  handlers: WorkerHandlers;
  port: number;
  host?: '127.0.0.1' | '0.0.0.0';
  artworkReadiness?: () => { ready: boolean };
  stopTimeoutMs?: number;
  queueFault?: QueueFaultExit;
}) {
  let stopping = false;
  const isDurableReady = () => !stopping && input.queue.durableReady;
  const server = createWorkerHealthServer({
    observability: input.queue.observability,
    isDurableReady,
    probeDurableReady: () => (isDurableReady() ? input.queue.checkDurableReady() : Promise.resolve(false)),
    artworkReadiness: input.artworkReadiness,
  });
  try {
    await input.queue.start();
    await input.queue.work(input.handlers);
    // A dropped connection while starting faults the queue for good, leaving the worker never
    // ready.
    if (!input.queue.durableReady) throw new Error('Queue faulted during start');
    const url = await server.listen(input.port, input.host);
    const fault = input.queueFault ?? {};
    const probeIntervalMs = fault.probeIntervalMs ?? QUEUE_FAULT_PROBE_INTERVAL_MS;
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
        // A fault raised after the last probe passed starts a new episode.
        else if (!input.queue.durableReady) superviseFault();
      });
    };
    const recoverOrExit = async () => {
      const deadline = Date.now() + (fault.windowMs ?? QUEUE_FAULT_WINDOW_MS);
      while (!stopping) {
        await sleep(Math.min(probeIntervalMs, deadline - Date.now()));
        if (stopping) return false;
        // A probe that hangs counts as failed once the window is over.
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
      // Stop work first so in-flight jobs finish or are released, then the health server, then the
      // pool.
      input.queue.observability.logger.error('worker_queue_fault_exit', { errorClass: 'QueueRuntimeError' });
      await settleWithin(input.queue.stop(), input.stopTimeoutMs ?? WORKER_STOP_TIMEOUT_MS);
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
        return isDurableReady();
      },
      stopWork() {
        stopping = true;
        return input.queue.stopWork();
      },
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
      input.stopTimeoutMs ?? WORKER_STOP_TIMEOUT_MS,
    );
    throw error;
  }
}

export interface QueueFaultExit {
  cleanup?: () => Promise<unknown>;
  cleanupTimeoutMs?: number;
  exit?: (code: number) => void;
  probeIntervalMs?: number;
  windowMs?: number;
}

/** Above pg-boss's own 30 s graceful stop, so a slow but working stop still completes. */
const WORKER_STOP_TIMEOUT_MS = 35_000;
const HEALTH_CLOSE_TIMEOUT_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 10_000;

/**
 * pg-boss 12.42 also emits `error` for failures it heals itself, so a fault is probed; one still
 * failing after 45 s exits 1 for Docker to restart. `useListenNotify` stays off.
 */
const QUEUE_FAULT_PROBE_INTERVAL_MS = 5_000;
const QUEUE_FAULT_WINDOW_MS = 45_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * `unref` suits the probe only: a shutdown bound must fire even when nothing else keeps the
 * process alive.
 */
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

export function installWorkerSignalHandlers(stop: () => Promise<void>): void {
  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      console.error('Worker shutdown timed out');
      process.exit(1);
    }, WORKER_STOP_TIMEOUT_MS);
    void stop().then(
      () => clearTimeout(deadline),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

/** A hung close cannot keep the process alive past `timeoutMs`. */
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

/**
 * Release the passes before the pool, each once: a signal during a fault exit must not close the
 * pool twice.
 */
export function createWorkerResources(input: { closePool: () => Promise<unknown> }) {
  let stopRunningPasses: (() => Promise<unknown>) | undefined;
  let passesStopped: Promise<void> | undefined;
  let released: Promise<void> | undefined;
  const stopPasses = () =>
    (passesStopped ??= (async () => {
      await stopRunningPasses?.();
    })());
  return {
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
