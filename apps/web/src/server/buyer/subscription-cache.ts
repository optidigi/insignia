import { type ActiveSubscriptionSnapshot, PartnerSubscriptionError } from '@insignia/shopify';

export const SUBSCRIPTION_CACHE_MS = 60_000;
export const SUBSCRIPTION_FRESHNESS_MARGIN_MS = 5_000;
/**
 * How old the last good answer may be when Shopify gives none. Only the two shopper checks accept
 * it.
 */
export const LAST_GOOD_ANSWER_MS = 24 * 60 * 60_000;
export const SUBSCRIPTION_CACHE_SHOPS = 1024;

/** A snapshot reused past the policy's maxAgeMs is projected as stale and the quote fails. */
export function subscriptionReuseMs(policyMaxAgeMs: number): number {
  if (!Number.isSafeInteger(policyMaxAgeMs) || policyMaxAgeMs < 1) throw new Error('Entitlement policy age invalid');
  return Math.max(0, Math.min(SUBSCRIPTION_CACHE_MS, policyMaxAgeMs - SUBSCRIPTION_FRESHNESS_MARGIN_MS));
}

export type SubscriptionTarget = {
  appId: string;
  shopId: string;
  tenantShopId: string;
  installationGeneration: string;
};

/**
 * After a failed read the last active answer serves for up to 24 hours, but not past its paid
 * period: the shop may have renewed, so throw the retryable error rather than refuse.
 */
export function createSubscriptionCache<
  T extends Pick<ActiveSubscriptionSnapshot, 'observedAt' | 'active' | 'trialEndsAt' | 'currentBillingCycle'>,
>(
  read: (target: SubscriptionTarget) => Promise<T>,
  policyMaxAgeMs: number,
  clock: () => number = Date.now,
  onLastGoodAnswer: (target: SubscriptionTarget) => void = () => {},
) {
  const reuseMs = subscriptionReuseMs(policyMaxAgeMs);
  type Answer = { value: T; afterFailure: boolean };
  const entries = new Map<string, { answer?: Answer; until: number; pending?: Promise<Answer> }>();

  async function settle(key: string, reading: Promise<T>, last: T | undefined): Promise<Answer> {
    try {
      const answer = { value: await reading, afterFailure: false };
      const observed = Date.parse(answer.value.observedAt);
      entries.delete(key);
      if (Number.isFinite(observed)) {
        entries.set(key, { answer, until: observed + reuseMs });
        for (const [other, item] of entries) {
          if (entries.size <= SUBSCRIPTION_CACHE_SHOPS) break;
          if (!item.pending) entries.delete(other);
        }
      }
      return answer;
    } catch (error) {
      const refused = error instanceof PartnerSubscriptionError && error.kind === 'shop_not_found';
      if (refused || !last || !lastGood(last)) {
        entries.delete(key);
        throw error;
      }
      const answer = { value: last, afterFailure: true };
      entries.set(key, { answer, until: clock() + SUBSCRIPTION_CACHE_MS });
      return answer;
    }
  }
  function lastGood(value: T): boolean {
    const now = clock();
    const age = now - Date.parse(value.observedAt);
    const paidUntil = Date.parse(value.currentBillingCycle?.endTime ?? value.trialEndsAt ?? '');
    return value.active && now < paidUntil && age >= 0 && age < LAST_GOOD_ANSWER_MS;
  }

  return async (target: SubscriptionTarget): Promise<T> => {
    const key = JSON.stringify([target.appId, target.shopId, target.tenantShopId, target.installationGeneration]);
    const entry = entries.get(key);
    const now = clock();
    const reusable =
      entry?.answer &&
      now < entry.until &&
      now >= Date.parse(entry.answer.value.observedAt) &&
      (!entry.answer.afterFailure || lastGood(entry.answer.value));
    let answer = entry?.pending ?? (reusable ? entry.answer : undefined);
    if (!answer) {
      answer = settle(key, read(target), entry?.answer?.value);
      entries.set(key, { ...entry, until: 0, pending: answer });
    }
    const { value, afterFailure } = await answer;
    if (afterFailure) onLastGoodAnswer(target);
    return value;
  };
}
