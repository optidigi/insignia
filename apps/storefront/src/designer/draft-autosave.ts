/**
 * Autosave of the unfinished design (#366): this long after its last change, and at least this long after the
 * previous autosave began. A draft save costs two of the session's 60 writes a minute (request admission and the
 * save), so continuous editing spends about 12 of them.
 */
const DELAY_MS = 2_000;
const SPACING_MS = 10_000;
/** A refused write that names no `Retry-After` is the session's per-minute limit: its window is a minute long. */
const PAUSE_DEFAULT_MS = 60_000;
/** Longest pause for one refusal, whatever `Retry-After` asks: a shorter wait than a visit, never a lasting stop. */
const PAUSE_MAX_MS = 300_000;

/**
 * How a failed draft write was refused with 429: `stop` for the lifetime session quota (nothing succeeds until the
 * session expires) and for a 429 that is not clearly the transient limit; otherwise the pause until a retry can
 * succeed, from `Retry-After` when sent. Not a rate limit: undefined.
 */
function rateLimit(error: unknown): 'stop' | { pauseMs: number } | undefined {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 429) return undefined;
  const { code, reason, retryAfter } = error as { code?: unknown; reason?: unknown; retryAfter?: unknown };
  const seconds = typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : 0;
  if (reason === 'SESSION_QUOTA' || !(seconds || code === 'RATE_LIMITED' || code === 'SESSION_RATE_LIMITED'))
    return 'stop';
  return { pauseMs: Math.min(seconds ? seconds * 1000 : PAUSE_DEFAULT_MS, PAUSE_MAX_MS) };
}

/**
 * When to save the latest draft. At most one draft waits; saves already started may still be running beside it.
 *
 * - `queue`: the draft waits for the delay, the spacing and any pause, and replaces the one already waiting;
 * - its time comes: it is built and `save` starts;
 * - a save is refused by the per-minute limit: pause, then the newest draft is saved;
 * - a save fails otherwise: it waits once more, unless something newer replaced it;
 * - a save is refused for good: stopped, nothing is saved any more;
 * - `flush`: the buyer closes the Designer and may leave the page, so a waiting draft is saved now, except in a pause;
 * - `cancel`: nothing waits, and running saves are aborted and not retried.
 */
export function createDraftAutosave<Draft>(
  save: (id: string, draft: Draft, signal: AbortSignal, closing: boolean) => Promise<unknown>,
) {
  /** The draft is built when it is sent. One that cannot be built is dropped. */
  type Pending = { id: string; draft: () => Draft; retried: boolean };
  let waiting: (Pending & { timer: ReturnType<typeof setTimeout> }) | undefined;
  const running = new Set<AbortController>();
  let lastStart = Number.NEGATIVE_INFINITY;
  // The session's lifetime quota is exhausted (429 SESSION_QUOTA), or a 429 is not clearly the transient per-minute
  // limit: further autosaves would only spend the writes a quote or Add to cart needs, so they stop for the rest of
  // the page load. Review still saves the draft as before.
  let stopped = false;
  // The transient per-minute limit (429 RATE_LIMITED, normally with no Retry-After) only pauses autosave: nothing is
  // sent before this time, then the latest pending design is saved (§8.2).
  let notBefore = Number.NEGATIVE_INFINITY;
  // Counts the saves started. Saves of one draft run one after another, so an older one can still be waiting or failing
  // when a newer one has started: only the newest started save recovers its design, or an older design would be saved
  // last.
  let started = 0;

  function wait(pending: Pending) {
    if (stopped) return;
    if (waiting) clearTimeout(waiting.timer);
    const now = Date.now();
    const ms = Math.max(DELAY_MS, lastStart + SPACING_MS - now, notBefore - now);
    waiting = { ...pending, timer: setTimeout(() => void start(), ms) };
  }
  async function start(closing = false) {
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
      await save(pending.id, draft, controller.signal, closing);
    } catch (error) {
      const refusal = rateLimit(error);
      const newest = number === started && !controller.signal.aborted;
      if (refusal === 'stop') stopped = true;
      else if (refusal) {
        // Pause, then send the latest design: a newer change already waiting is moved to after the pause, otherwise
        // this refused one waits (its refusal does not use up the retry), unless a cancellation has dropped it or a
        // newer save has started, which recovers its own design.
        notBefore = Date.now() + refusal.pauseMs;
        const latest = waiting ?? (newest ? pending : undefined);
        if (latest) wait(latest);
      }
      // Any other failure is retried once, unless a newer change, a newer save or a cancellation has replaced it.
      else if (newest && !waiting && !pending.retried) wait({ ...pending, retried: true });
    } finally {
      running.delete(controller);
    }
  }
  return {
    queue: (id: string, draft: () => Draft) => wait({ id, draft, retried: false }),
    flush() {
      if (!waiting || Date.now() < notBefore) return;
      clearTimeout(waiting.timer);
      void start(true);
    },
    /** Drop the waiting draft and fence any save in flight: its late answer no longer sets a reopen pointer. */
    cancel() {
      if (waiting) clearTimeout(waiting.timer);
      waiting = undefined;
      for (const controller of running) controller.abort();
      running.clear();
    },
  };
}
