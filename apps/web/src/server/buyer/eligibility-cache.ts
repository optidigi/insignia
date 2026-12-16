/**
 * How long one storefront eligibility read is reused. Effective publication changes are written by the
 * web publish path, the worker, the operator hold command and the privacy finalizer, so no in-process
 * event sees all of them; this bound is the invalidation. A newly published product therefore shows
 * Customize on new page loads within 5 s, and an unpublished or uninstalled one stops within 5 s.
 */
export const ELIGIBILITY_CACHE_MS = 5_000;
/** Per signed proxy shop domain: its shop row and active current installation. */
const MAX_SHOPS = 1024;
/** Per (shop, installation generation, product): whether the product has an effective required publication. */
const MAX_ANSWERS = 8192;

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
function createShortMemo<T>(maxEntries: number, clock: () => number) {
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
        entry = { until: now + ELIGIBILITY_CACHE_MS, value, callers: 0, abandoned };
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

/**
 * Reuse for the storefront eligibility hint only (`GET /v1/eligibility`). It never feeds the config read,
 * sessions, proposals or acceptance: those keep reading the shop, installation and effective publication
 * themselves. The answer depends only on the signed shop, its current installation and the product's
 * effective publication; it is the same for every buyer, Market, country and currency, so none of those
 * are part of a key.
 */
export function createEligibilityCache<Shop>(clock: () => number = Date.now) {
  const shops = createShortMemo<Shop | null>(MAX_SHOPS, clock);
  const answers = createShortMemo<boolean>(MAX_ANSWERS, clock);
  return {
    /** An unknown or inactive shop (null) is not kept, so a new install is answered at once. */
    shop: (shopDomain: string, load: () => Promise<Shop | null>) =>
      shops.read(shopDomain, load, (value) => value !== null),
    /** `signal`: the asking request's; `load` gets a signal that aborts once every request sharing it has gone. */
    configured: (
      scope: { shopId: string; installationGeneration: string; productId: string },
      load: (abandoned: AbortSignal) => Promise<boolean>,
      signal?: AbortSignal,
    ) =>
      answers.read(
        JSON.stringify([scope.shopId, scope.installationGeneration, scope.productId]),
        load,
        undefined,
        signal,
      ),
    get size() {
      return { shops: shops.size, answers: answers.size };
    },
  };
}
