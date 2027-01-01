import type { BuyerCartCapacity } from '@insignia/contracts';

export type Admission =
  | { status: 'ADMIT'; bounds: { totalCartLines: number; customizedQuantity: number } }
  | {
      status: 'REJECT';
      reason:
        | 'INVALID_PROJECTION'
        | 'INCOMPLETE_CUSTOMIZED_SUBSET'
        | 'BUCKET_COUNT'
        | 'CART_LINES'
        | 'PHYSICAL_QUANTITY'
        | 'INVALID_SUBSET';
    };
/** Quantity is not signed in v3: the accepted quantities are bounded here, and the Functions bound the cart's
 * own. Projection values are hints; signed economics come only from server allocation. `capacity` is what the
 * active release's Functions accept. */
export function admitCandidate(
  capacity: BuyerCartCapacity,
  lines: readonly { index: number; quantity: number }[],
  projection: { ordinaryLineHint: number; unresolvedManagedLineHint?: number },
): Admission {
  if (
    !Number.isSafeInteger(projection.ordinaryLineHint) ||
    projection.ordinaryLineHint < 0 ||
    !Number.isSafeInteger(projection.unresolvedManagedLineHint ?? 0) ||
    (projection.unresolvedManagedLineHint ?? 0) < 0
  )
    return { status: 'REJECT', reason: 'INVALID_PROJECTION' };
  if ((projection.unresolvedManagedLineHint ?? 0) > 0)
    return { status: 'REJECT', reason: 'INCOMPLETE_CUSTOMIZED_SUBSET' };
  if (lines.length === 0 || lines.length > capacity.variants) return { status: 'REJECT', reason: 'BUCKET_COUNT' };
  if (lines.length + projection.ordinaryLineHint > capacity.cartLines)
    return { status: 'REJECT', reason: 'CART_LINES' };
  let quantity = 0;
  for (const [i, m] of lines.entries()) {
    if (m.index !== i || !Number.isSafeInteger(m.quantity) || m.quantity <= 0)
      return { status: 'REJECT', reason: 'INVALID_SUBSET' };
    quantity += m.quantity;
    if (m.quantity > capacity.quantity || quantity > (capacity.cartQuantity ?? Number.MAX_SAFE_INTEGER))
      return { status: 'REJECT', reason: 'PHYSICAL_QUANTITY' };
  }
  return {
    status: 'ADMIT',
    bounds: { totalCartLines: lines.length + projection.ordinaryLineHint, customizedQuantity: quantity },
  };
}
