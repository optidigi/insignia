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
  /** Bound on stopping the queue after a failed start; past it the caller still exits. */
  stopTimeoutMs?: number;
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

/** Above pg-boss's own 30 s graceful stop, so a slow but working stop still completes. */
const FAILED_START_STOP_TIMEOUT_MS = 35_000;

function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

/** A failed start ends the process non-zero, so the container restart policy retries it; a hung close of the
 * remaining connections cannot keep it alive past `timeoutMs`. */
export async function exitAfterFailedStart(
  error: unknown,
  input: { cleanup: () => Promise<unknown>; timeoutMs?: number; exit?: (code: number) => void },
): Promise<never> {
  process.exitCode = 1;
  console.error(error);
  await settleWithin(input.cleanup(), input.timeoutMs ?? 10_000);
  (input.exit ?? process.exit)(1);
  // Only an injected exit returns; nothing after a failed start may continue.
  throw error;
}
