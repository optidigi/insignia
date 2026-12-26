/**
 * Time waiting for a connection counts against the TTL. One shared TTL makes insertion order
 * expiry order. A read all callers abandoned is aborted, and a later caller starts afresh.
 */
export function createShortMemo<T>(maxEntries: number, ttlMs: number, clock: () => number) {
  type Entry = { until: number; value: Promise<T>; callers: number; abandoned: AbortController };
  const entries = new Map<string, Entry>();
  function bound(now: number) {
    for (const [key, entry] of entries) {
      if (entries.size < maxEntries && entry.until > now) break;
      entries.delete(key);
    }
  }
  function join(entry: Entry, signal: AbortSignal | undefined) {
    if (!signal) {
      entry.callers = Number.POSITIVE_INFINITY;
      return;
    }
    if (signal.aborted) return;
    entry.callers++;
    const leave = () => {
      if (--entry.callers === 0) entry.abandoned.abort();
    };
    signal.addEventListener('abort', leave, { once: true });
    const settled = () => signal.removeEventListener('abort', leave);
    entry.value.then(settled, settled);
  }
  return {
    read(
      key: string,
      load: (abandoned: AbortSignal) => Promise<T>,
      keep: (value: T) => boolean = () => true,
      signal?: AbortSignal,
    ): Promise<T> {
      const now = clock();
      let entry = entries.get(key);
      if (!entry || now >= entry.until || entry.abandoned.signal.aborted) {
        entries.delete(key);
        bound(now);
        const abandoned = new AbortController();
        const value = load(abandoned.signal).then(
          (result) => {
            if (!keep(result) && entries.get(key)?.value === value) entries.delete(key);
            return result;
          },
          (error: unknown) => {
            if (entries.get(key)?.value === value) entries.delete(key);
            throw error;
          },
        );
        entry = { until: now + ttlMs, value, callers: 0, abandoned };
        entries.set(key, entry);
      }
      join(entry, signal);
      return entry.value;
    },
    get size() {
      return entries.size;
    },
  };
}
