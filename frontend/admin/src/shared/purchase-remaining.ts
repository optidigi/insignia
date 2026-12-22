type Counted = { readonly quantity: number; readonly refundedQuantity?: number | undefined };

/** What refunds and removals leave to make. The ordered quantity and the paid amounts stay as they were. */
export const remainingQuantity = ({ quantity, refundedQuantity = 0 }: Counted): number => quantity - refundedQuantity;

export const remainingTotal = (entries: readonly Counted[]): bigint =>
  entries.reduce((sum, entry) => sum + BigInt(remainingQuantity(entry)), 0n);

export const hasRefunded = (entries: readonly Counted[]): boolean => entries.some((entry) => !!entry.refundedQuantity);

/** Everything was refunded or removed, so nothing is made. */
export const nothingToMake = (entries: readonly Counted[]): boolean =>
  entries.length > 0 && entries.every((entry) => remainingQuantity(entry) === 0);
