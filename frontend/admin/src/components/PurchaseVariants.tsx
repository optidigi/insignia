import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import { formatExactCount } from '@insignia/ui-localization/core';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { purchasedVariantLabel } from '../shared/purchase-presentation.ts';
import { remainingQuantity, remainingTotal } from '../shared/purchase-remaining.ts';
import AdminDisclosure from './AdminDisclosure';

/** Keep small selections visible and disclose the full retained quantity vector on demand. */
export default function PurchaseVariants({
  group,
  lines,
  outdated,
}: {
  group: PurchaseGroup;
  lines: PurchaseView['lines'];
  /** The quantities are outdated: name the variants only. */
  outdated: boolean;
}) {
  const { t, formatLocale } = useAdminLocale();
  const number = new Intl.NumberFormat(formatLocale);
  const variants = group.variants.map((variant) => ({
    ...variant,
    label: purchasedVariantLabel(
      lines.find((line) => line.productId === group.productId && line.variantId === variant.variantId),
      t('orders:items.variantUnavailable'),
    ),
    refunded: variant.refundedQuantity
      ? t('orders:items.refundedCount', { formattedCount: number.format(variant.refundedQuantity) })
      : '',
  }));
  if (outdated) return <s-text color="subdued">{variants.flatMap(({ label }) => label ?? []).join(' · ')}</s-text>;
  if (variants.length <= 3)
    return (
      <s-text color="subdued">
        {variants
          .map((variant) =>
            [variant.label, `× ${remainingQuantity(variant)}`, variant.refunded && `(${variant.refunded})`]
              .filter(Boolean)
              .join(' '),
          )
          .join(' · ')}
      </s-text>
    );
  const summary = t('orders:counts.variantAndItems', {
    count: variants.length,
    formattedVariantCount: number.format(variants.length),
    formattedItemCount: formatExactCount(remainingTotal(variants), formatLocale).formatted,
  });
  return (
    <AdminDisclosure label={summary}>
      <s-stack gap="small">
        <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small">
          <s-text type="strong">{t('orders:items.variant')}</s-text>
          <s-text type="strong">{t('orders:items.quantity')}</s-text>
        </s-grid>
        {variants.map((variant) => (
          <s-grid key={variant.variantId} gridTemplateColumns="minmax(0, 1fr) auto" gap="small">
            <s-text color="subdued">
              {[variant.label, variant.refunded && `(${variant.refunded})`].filter(Boolean).join(' ')}
            </s-text>
            <s-text>{number.format(remainingQuantity(variant))}</s-text>
          </s-grid>
        ))}
      </s-stack>
    </AdminDisclosure>
  );
}
