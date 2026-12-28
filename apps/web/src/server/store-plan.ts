import type { UsagePlan } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import type { TrackUsage } from '@insignia/observability';
import type { ActiveSubscriptionSnapshot } from '@insignia/shopify';
import { webObservability } from './observability.ts';

const plans: ReadonlyMap<string, UsagePlan> = new Map([
  ['insignia-free', 'free'],
  ['insignia-standard', 'standard'],
  ['insignia-pro', 'pro'],
]);

/** Keeps the plan of a new answer from Shopify, unless it names none of ours. The caller doesn't wait for it. */
export async function keepStorePlan(
  core: Pick<DurableCore, 'storePlans'>,
  track: TrackUsage | undefined,
  shopId: string,
  answer: Pick<ActiveSubscriptionSnapshot, 'active' | 'items' | 'observedAt'>,
): Promise<void> {
  try {
    const plan = answer.active ? plans.get(answer.items.length === 1 ? answer.items[0]!.handle : '') : 'none';
    if (!plan) return;
    const from = await core.storePlans.see(shopId, plan, answer.observedAt);
    if (from) track?.({ shopId }, 'plan_changed', { from, to: plan });
  } catch {
    webObservability.logger.warn('store_plan_not_saved', { shopId });
  }
}
