import type { BillingView } from './billing-view.js';

/**
 * The one subscription status the Billing page shows. Shopify's `cancelAtEndOfCycle` (scheduledCancellation)
 * means a verified subscription stays active only until its current trial or billing period ends, so it is a
 * status of its own rather than "active" beside a separate cancellation notice.
 */
export type BillingStatus =
  | { kind: 'unverified' }
  | { kind: 'inactive' }
  | { kind: 'trial' }
  | { kind: 'active' }
  | { kind: 'ending'; endsAt: string | null };

export function billingStatus(
  view: Pick<BillingView, 'status' | 'scheduledCancellation' | 'trialEndsAt' | 'currentCycle'>,
): BillingStatus {
  if (view.status === 'unavailable') return { kind: 'unverified' };
  if (view.status === 'inactive') return { kind: 'inactive' };
  if (view.scheduledCancellation)
    return {
      kind: 'ending',
      endsAt: view.status === 'trial' ? view.trialEndsAt : (view.currentCycle?.endTime ?? null),
    };
  return { kind: view.status };
}
