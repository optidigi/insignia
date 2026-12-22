import { createShortMemo } from './short-memo.ts';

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
 * Reuse for the storefront eligibility hint only (`GET /v1/eligibility`). It never feeds the config read,
 * sessions, proposals or acceptance: those keep reading the shop, installation and effective publication
 * themselves. The answer depends only on the signed shop, its current installation and the product's
 * effective publication; it is the same for every buyer, Market, country and currency, so none of those
 * are part of a key.
 */
export function createEligibilityCache<Shop>(clock: () => number = Date.now) {
  const shops = createShortMemo<Shop | null>(MAX_SHOPS, ELIGIBILITY_CACHE_MS, clock);
  const answers = createShortMemo<boolean>(MAX_ANSWERS, ELIGIBILITY_CACHE_MS, clock);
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
