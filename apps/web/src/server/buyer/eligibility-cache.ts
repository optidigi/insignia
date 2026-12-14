/**
 * How long one storefront eligibility read is reused. Effective publication changes are written by the
 * web publish path, the worker, the operator hold command and the privacy finalizer, so no in-process
 * event sees all of them; this bound is the invalidation. A newly published product therefore shows
 * Customise on new page loads within 5 s, and an unpublished or uninstalled one stops within 5 s.
 */
export const ELIGIBILITY_CACHE_MS = 5_000;
/** Per signed proxy shop domain: its shop row and active current installation. */
const MAX_SHOPS = 1024;
/** Per (shop, installation generation, product): whether the product has an effective required publication. */
const MAX_ANSWERS = 8192;

/**
 * Single-flight reuse for a fixed time from when the read started. Failures are never kept, nor results
 * `keep` refuses. All entries share one lifetime, so the Map's insertion order is expiry order: expired
 * entries are swept from the front, and when the bound is still reached the oldest entry is dropped.
 */
function createShortMemo<T>(maxEntries: number, clock: () => number) {
  const entries = new Map<string, { until: number; value: Promise<T> }>();
  function bound(now: number) {
    for (const [key, entry] of entries) {
      if (entries.size < maxEntries && entry.until > now) break;
      entries.delete(key);
    }
  }
  return {
    read(key: string, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
      const now = clock();
      const entry = entries.get(key);
      if (entry && now < entry.until) return entry.value;
      entries.delete(key);
      bound(now);
      const value = load().then(
        (result) => {
          if (!keep(result) && entries.get(key)?.value === value) entries.delete(key);
          return result;
        },
        (error: unknown) => {
          if (entries.get(key)?.value === value) entries.delete(key);
          throw error;
        },
      );
      entries.set(key, { until: now + ELIGIBILITY_CACHE_MS, value });
      return value;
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
    configured: (
      scope: { shopId: string; installationGeneration: string; productId: string },
      load: () => Promise<boolean>,
    ) => answers.read(JSON.stringify([scope.shopId, scope.installationGeneration, scope.productId]), load),
    get size() {
      return { shops: shops.size, answers: answers.size };
    },
  };
}
