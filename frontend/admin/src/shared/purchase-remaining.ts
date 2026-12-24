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

const refundedTotal = (entries: readonly Counted[]): number =>
  entries.reduce((sum, { refundedQuantity = 0 }) => sum + refundedQuantity, 0);

/** Staff edited the order and Shopify's current counts could not be read, so the stored ones are outdated: show none. */
export const quantitiesOutdated = (purchase: Pick<PurchaseView, 'orderEditedAt'>): boolean =>
  purchase.orderEditedAt === null;

/** Whether the refunds leave no doubt about what to make: the counts of the lines and of the designs include exactly the
 * units they name, and Shopify calls the order partially refunded, or refunded with nothing left. A refund of only an
 * amount takes no unit off (#1365: the sheet names it, see `amountRefunded`). The status is the whole order's: while it
 * is still `PAID` no money has moved, but a later refund still pending does not show. */
export function refundsSettled({ financialStatus, refunds, lines, groups }: PurchaseView): boolean {
  const refundLines = refunds.flatMap((refund) => refund.lines);
  return (
    refunds.length > 0 &&
    (financialStatus === 'PARTIALLY_REFUNDED' || (financialStatus === 'REFUNDED' && nothingToMake(lines))) &&
    lines.every(
      ({ orderLineId, refundedQuantity = 0 }) =>
        refundedQuantity ===
        refundLines.reduce((sum, { lineId, quantity }) => sum + (lineId === orderLineId ? quantity : 0), 0),
    ) &&
    // The sheet prints the designs, whose counts are missing when the order's lines cannot be matched to them.
    refundedTotal(lines) === refundedTotal(groups.flatMap((group) => group.variants))
  );
}

/** What the refunds that name no item sent back together, in the order's currency. Insignia can't tell why. */
export function amountRefunded(refunds: PurchaseView['refunds']): { minor: string; currency: string } | null {
  const amounts = refunds.filter(({ lines }) => lines.every(({ quantity }) => quantity === 0));
  const minor = amounts.reduce((sum, { amountMinor }) => sum + BigInt(amountMinor), 0n);
  return amounts[0] && minor > 0n ? { minor: minor.toString(), currency: amounts[0].currency } : null;
}
