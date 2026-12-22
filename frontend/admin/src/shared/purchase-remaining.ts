import type { PurchaseView } from '@insignia/contracts';
import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import { formatExactCount } from '@insignia/ui-localization/core';

type Counted = { readonly quantity: number; readonly refundedQuantity?: number | undefined };

/** What refunds and removals leave to make. The ordered quantity and the paid amounts stay as they were. */
export const remainingQuantity = ({ quantity, refundedQuantity = 0 }: Counted): number => quantity - refundedQuantity;

export const remainingTotal = (entries: readonly Counted[]): bigint =>
  entries.reduce((sum, entry) => sum + BigInt(remainingQuantity(entry)), 0n);

export const hasRefunded = (entries: readonly Counted[]): boolean => entries.some((entry) => !!entry.refundedQuantity);

/** Everything was refunded or removed, so nothing is made. */
export const nothingToMake = (entries: readonly Counted[]): boolean =>
  entries.length > 0 && entries.every((entry) => remainingQuantity(entry) === 0);

/** An order's items as the order page and the orders list say them: what is left to make once units went off. */
export function orderItemCount(lines: readonly Counted[], t: AdminLocaleSnapshot['t'], formatLocale: string): string {
  const exact = formatExactCount(remainingTotal(lines), formatLocale);
  if (hasRefunded(lines)) return t('orders:items.leftToMake', { formattedCount: exact.formatted });
  return exact.kind === 'plural'
    ? t('orders:counts.items', { count: exact.count, formattedCount: exact.formatted })
    : t('orders:counts.itemsExact', { formattedCount: exact.formatted });
}

/** Whether the refunds leave no doubt about what to make: each one names the units it took off, the counts include
 * exactly those, and Shopify says the rest is paid for. A refund of only an amount, a refund whose money has not moved
 * (still `PAID`) or a full refund with units left on the order says nothing certain. */
export function refundsSettled({ financialStatus, refunds, lines }: PurchaseView): boolean {
  const refundLines = refunds.flatMap((refund) => refund.lines);
  return (
    refunds.length > 0 &&
    (financialStatus === 'PARTIALLY_REFUNDED' || (financialStatus === 'REFUNDED' && nothingToMake(lines))) &&
    refunds.every((refund) => refund.lines.some(({ quantity }) => quantity > 0)) &&
    lines.every(
      ({ orderLineId, refundedQuantity = 0 }) =>
        refundedQuantity ===
        refundLines.reduce((sum, { lineId, quantity }) => sum + (lineId === orderLineId ? quantity : 0), 0),
    )
  );
}
