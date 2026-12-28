import type { Server, ServerResponse } from 'node:http';

/**
 * A cut-off publish can leave its product as a draft in Shopify, so on SIGTERM web keeps serving
 * until running publishes have answered.
 */

/**
 * Docker kills web 40 s after SIGTERM (`stop_grace_period` in infra's Compose file). Web ends at
 * most 35 s after it.
 */
export const PUBLICATION_DRAIN_MS = 34_000;
const LAST_MS = 1_000;
/**
 * The `resend` answer leaves just before web exits; a deploy then has the next container routed
 * within about 10 s.
 */
export const RESTART_WAIT_MS = 20_000;

const last = new Set<(timeoutMs: number) => Promise<void>>();
/** Work for the last moment before web ends. It gets its time limit and must keep to it. */
export const beforeStop = (work: (timeoutMs: number) => Promise<void>) => void last.add(work);
const finishLast = (limit: Promise<unknown>) =>
  Promise.race([Promise.allSettled([...last].map((work) => work(LAST_MS))), limit]);

const running = new Set<Promise<unknown>>();
let drained: Promise<boolean> | undefined;

export async function runPublication<T>(publish: () => Promise<T>, refused: () => T): Promise<T> {
  if (drained) {
    await drained;
    return refused();
  }
  const publication = publish();
  running.add(publication);
  try {
    return await publication;
  } finally {
    running.delete(publication);
  }
}

export const isStopping = () => drained !== undefined;

const after = (ms: number) => new Promise<false>((resolve) => setTimeout(resolve, ms, false));

export function finishPublicationsOnStop(server: Server): void {
  const answering = new Set<ServerResponse>();
  server.on('request', (_request, response: ServerResponse) => {
    answering.add(response);
    response.once('close', () => answering.delete(response));
  });

  async function drain() {
    const again = new Promise<false>((resolve) => process.once('SIGTERM', () => resolve(false)));
    const publications = running.size;
    const startedAt = performance.now();
    drained = Promise.race([Promise.allSettled(running).then(() => true), after(PUBLICATION_DRAIN_MS), again]);
    const finished = await drained;
    const durationMs = Math.round(performance.now() - startedAt);
    const limit = after(LAST_MS);
    let logged: Promise<unknown> | undefined;
    try {
      const { webObservability } = await import('./observability.js');
      webObservability.logger[finished ? 'info' : 'warn']('web_publications_drained', {
        publicationDrain: { publications, durationMs, outcome: finished ? 'finished' : 'cut_off' },
      });
      // The signal would end the process before pino's background write.
      logged = Promise.race([webObservability.written(), limit]);
    } catch {}
    const ended = finishLast(limit);
    const answered = [...answering].map((response) => new Promise((resolve) => response.once('close', resolve)));
    await Promise.race([Promise.all(answered), limit, again]);
    await Promise.all([logged, ended]);
  }

  process.once('SIGTERM', async () => {
    if (running.size) await drain();
    else if (last.size) {
      // Web still accepts requests meanwhile; a publish that starts now would be cut off.
      drained = Promise.resolve(true);
      await finishLast(after(LAST_MS));
    }
    // Without a listener the signal has its default effect again: the process ends at once.
    process.removeAllListeners('SIGTERM');
    process.kill(process.pid, 'SIGTERM');
  });
}
