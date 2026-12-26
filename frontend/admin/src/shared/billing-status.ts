import type { BillingView } from './billing-view.js';

/** `cancelAtEndOfCycle` means the subscription stays active only until the period ends, so it is a status of its
 * own. */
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

/** Only a verified `ending` status claims that access ends: a plan change may be a switch. */
export type CancellationNotice =
  { kind: 'wont-renew'; endsAt: string } | { kind: 'access-until'; endsAt: string } | { kind: 'general' };

/** Null while a plan change is pending: the merchant already chose. */
export function planEnding(view: Parameters<typeof billingStatus>[0] & Pick<BillingView, 'pendingChange'>) {
  const status = billingStatus(view);
  return status.kind === 'ending' && !view.pendingChange ? { endsAt: status.endsAt } : null;
}

export function cancellationNotice(status: BillingStatus, pendingChange: boolean): CancellationNotice | null {
  if (status.kind !== 'ending') return null;
  if (!status.endsAt) return { kind: 'general' };
  return { kind: pendingChange ? 'access-until' : 'wont-renew', endsAt: status.endsAt };
}
