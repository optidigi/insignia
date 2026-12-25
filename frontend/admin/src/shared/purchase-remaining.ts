import type { PurchaseView } from '@insignia/contracts';
import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import { formatExactCount } from '@insignia/ui-localization/core';

type Counted = { readonly quantity: number; readonly refundedQuantity?: number | undefined };

export const remainingQuantity = ({ quantity, refundedQuantity = 0 }: Counted): number => quantity - refundedQuantity;

export const remainingTotal = (entries: readonly Counted[]): bigint =>
  entries.reduce((sum, entry) => sum + BigInt(remainingQuantity(entry)), 0n);

export const nothingToMake = (entries: readonly Counted[]): boolean =>
  entries.length > 0 && entries.every((entry) => remainingQuantity(entry) === 0);

const left = <T>(entries: readonly T[], counts: (entry: T) => readonly Counted[]): readonly T[] => {
  const making = entries.filter((entry) => !nothingToMake(counts(entry)));
  return making.length ? making : entries;
};
export const variantsToMake = <T extends Counted>(variants: readonly T[]): readonly T[] =>
  left(variants, (variant) => [variant]);
export const designsToMake = <T extends { readonly variants: readonly Counted[] }>(
  groups: readonly T[],
): readonly T[] => left(groups, ({ variants }) => variants);

/** Shipped units still count: Insignia doesn't know which units Shopify shipped. */
export function orderItemCount(lines: readonly Counted[], t: AdminLocaleSnapshot['t'], formatLocale: string): string {
  const exact = formatExactCount(remainingTotal(lines), formatLocale);
  return exact.kind === 'plural'
    ? t('orders:counts.items', { count: exact.count, formattedCount: exact.formatted })
    : t('orders:counts.itemsExact', { formattedCount: exact.formatted });
}

const refundedTotal = (entries: readonly Counted[]): number =>
  entries.reduce((sum, { refundedQuantity = 0 }) => sum + refundedQuantity, 0);

/** Staff edited the order and current counts are unreadable: show none of the stored ones. */
export const quantitiesOutdated = (purchase: Pick<PurchaseView, 'orderEditedAt'>): boolean =>
  purchase.orderEditedAt === null;

/** A money-only refund takes no unit off. While the status is `PAID` no money has moved, though a later pending
 * refund does not show. */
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
    refundedTotal(lines) === refundedTotal(groups.flatMap((group) => group.variants))
  );
}

export function amountRefunded(refunds: PurchaseView['refunds']): { minor: string; currency: string } | null {
  const amounts = refunds.filter(({ lines }) => lines.every(({ quantity }) => quantity === 0));
  const minor = amounts.reduce((sum, { amountMinor }) => sum + BigInt(amountMinor), 0n);
  return amounts[0] && minor > 0n ? { minor: minor.toString(), currency: amounts[0].currency } : null;
}
