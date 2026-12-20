import type { Server, ServerResponse } from 'node:http';

/**
 * Publishes running in this process, and how web stops while one runs (#1161). A publish that is cut off can leave its
 * product as a draft in Shopify, so on SIGTERM web keeps serving until the running publishes have finished and
 * answered. Nothing is closed first: a publish still needs the database, the signer and release verification. Without
 * a running publish web ends at once, with the signal's own exit status.
 */

/** Docker kills web 40 s after SIGTERM (`stop_grace_period` in infra's Compose file). Web ends at most 35 s after it. */
export const PUBLICATION_DRAIN_MS = 34_000;
/** What is left after that for the last answers and the log line. */
const LAST_MS = 1_000;
/** How long the editor waits before it re-sends a publish that a stopping web answered with `resend`. That answer
 * leaves just before web exits; a deploy then has the next container routed within about 10 s. */
export const RESTART_WAIT_MS = 20_000;

const running = new Set<Promise<unknown>>();
/** Set once web is stopping; resolves when the publishes have finished (true) or are cut off (false). */
let drained: Promise<boolean> | undefined;

/** Runs a publish. While web is stopping it starts none: `refused` answers once the running ones are done. */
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

/** Handles SIGTERM for the built server. */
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
    } catch {
      /* Logging never keeps web from stopping. */
    }
    const answered = [...answering].map((response) => new Promise((resolve) => response.once('close', resolve)));
    await Promise.race([Promise.all(answered), limit, again]);
    await logged;
  }

  process.once('SIGTERM', async () => {
    if (running.size) await drain();
    // Without a listener the signal has its default effect again: the process ends at once, open connections included.
    process.removeAllListeners('SIGTERM');
    process.kill(process.pid, 'SIGTERM');
  });
}
