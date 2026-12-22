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

/**
 * What the Billing page says about a scheduled cancellation. Only a verified `ending` status makes an access-end
 * claim. A pending plan change may mean the merchant is switching rather than leaving, so the end date then stays
 * neutral instead of saying the subscription won't renew.
 */
export type CancellationNotice =
  { kind: 'wont-renew'; endsAt: string } | { kind: 'access-until'; endsAt: string } | { kind: 'general' };

/**
 * When the current plan ends without a next one: Home then asks to choose a plan. Null while the plan continues, is
 * not verified, or a plan change is pending, because the merchant already chose then.
 */
export function planEnding(view: Parameters<typeof billingStatus>[0] & Pick<BillingView, 'pendingChange'>) {
  const status = billingStatus(view);
  return status.kind === 'ending' && !view.pendingChange ? { endsAt: status.endsAt } : null;
}

export function cancellationNotice(status: BillingStatus, pendingChange: boolean): CancellationNotice | null {
  if (status.kind !== 'ending') return null;
  if (!status.endsAt) return { kind: 'general' };
  return { kind: pendingChange ? 'access-until' : 'wont-renew', endsAt: status.endsAt };
}
