/**
 * Single-flight reuse for a fixed time from when the read was asked for: time a read waits for a free connection
 * slot counts against it. Failures are never kept, nor results `keep` refuses. All entries share one lifetime, so the
 * Map's insertion order is expiry order: expired entries are swept from the front, and when the bound is still
 * reached the oldest entry is dropped.
 *
 * A caller may pass its request's `signal`. The read's own signal aborts once every caller sharing it has gone (a
 * caller without a signal never goes), so a read still waiting for a slot can be skipped; a later caller then starts
 * a fresh read instead of sharing the abandoned one.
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
