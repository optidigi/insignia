/**
 * A draft save costs two of the session's 60 writes a minute, so continuous editing spends about
 * 12 of them.
 */
const DELAY_MS = 2_000;
const SPACING_MS = 10_000;
/** A refusal without `Retry-After` is the session's per-minute limit. */
const PAUSE_DEFAULT_MS = 60_000;
const PAUSE_MAX_MS = 300_000;

/**
 * `stop` for the lifetime session quota and any 429 not clearly the transient limit; undefined
 * when not a rate limit.
 */
function rateLimit(error: unknown): 'stop' | { pauseMs: number } | undefined {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 429) return undefined;
  const { code, reason, retryAfter } = error as { code?: unknown; reason?: unknown; retryAfter?: unknown };
  const seconds = typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : 0;
  if (reason === 'SESSION_QUOTA' || !(seconds || code === 'RATE_LIMITED' || code === 'SESSION_RATE_LIMITED'))
    return 'stop';
  return { pauseMs: Math.min(seconds ? seconds * 1000 : PAUSE_DEFAULT_MS, PAUSE_MAX_MS) };
}

export function createDraftAutosave<Draft>(save: (id: string, draft: Draft, signal: AbortSignal) => Promise<unknown>) {
  type Pending = { id: string; draft: () => Draft; retried: boolean };
  let waiting: (Pending & { timer: ReturnType<typeof setTimeout> }) | undefined;
  const running = new Set<AbortController>();
  let lastStart = Number.NEGATIVE_INFINITY;
  // Further autosaves would only spend the writes a quote or Add to cart needs.
  let stopped = false;
  let notBefore = Number.NEGATIVE_INFINITY;
  // Only the newest started save recovers its design, or an older design would be saved last.
  let started = 0;

  function wait(pending: Pending) {
    if (stopped) return;
    if (waiting) clearTimeout(waiting.timer);
    const now = Date.now();
    const ms = Math.max(DELAY_MS, lastStart + SPACING_MS - now, notBefore - now);
    waiting = { ...pending, timer: setTimeout(() => void start(), ms) };
  }
  async function start() {
    const pending = waiting;
    waiting = undefined;
    if (!pending || stopped) return;
    let draft: Draft;
    try {
      draft = pending.draft();
    } catch {
      return;
    }
    const controller = new AbortController();
    const number = ++started;
    running.add(controller);
    lastStart = Date.now();
    try {
      await save(pending.id, draft, controller.signal);
    } catch (error) {
      const refusal = rateLimit(error);
      const newest = number === started && !controller.signal.aborted;
      if (refusal === 'stop') stopped = true;
      else if (refusal) {
        // The refused save's retry is not used up by the pause.
        notBefore = Date.now() + refusal.pauseMs;
        const latest = waiting ?? (newest ? pending : undefined);
        if (latest) wait(latest);
      } else if (newest && !waiting && !pending.retried) wait({ ...pending, retried: true });
    } finally {
      running.delete(controller);
    }
  }
  return {
    queue: (id: string, draft: () => Draft) => wait({ id, draft, retried: false }),
    flush() {
      if (!waiting || Date.now() < notBefore) return;
      clearTimeout(waiting.timer);
      void start();
    },
    /** A late answer of a fenced save must not set a reopen pointer. */
    cancel() {
      if (waiting) clearTimeout(waiting.timer);
      waiting = undefined;
      for (const controller of running) controller.abort();
      running.clear();
    },
  };
}
