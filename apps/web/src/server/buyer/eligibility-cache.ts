import { createShortMemo } from './short-memo.ts';

/**
 * Publication changes come from several processes, so no in-process event sees them all: this
 * bound is the invalidation.
 */
export const ELIGIBILITY_CACHE_MS = 5_000;
const MAX_SHOPS = 1024;
const MAX_ANSWERS = 8192;

/**
 * For the eligibility hint only, never the config read, sessions, proposals or acceptance. The
 * answer is the same for every buyer, Market, country and currency.
 */
export function createEligibilityCache<Shop>(clock: () => number = Date.now) {
  const shops = createShortMemo<Shop | null>(MAX_SHOPS, ELIGIBILITY_CACHE_MS, clock);
  const answers = createShortMemo<boolean>(MAX_ANSWERS, ELIGIBILITY_CACHE_MS, clock);
  return {
    /** An unknown or inactive shop is not kept, so a new install is answered at once. */
    shop: (shopDomain: string, load: () => Promise<Shop | null>) =>
      shops.read(shopDomain, load, (value) => value !== null),
    /** `load` gets a signal that aborts once every request sharing it has gone. */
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
