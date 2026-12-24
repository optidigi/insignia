import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import { formatExactCount } from '@insignia/ui-localization/core';
import { type GeometryV1, validateGeometry } from '@insignia/ui-visualizer/geometry';
import { useEffect, useState } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { purchasedVariantLabel } from '../shared/purchase-presentation.ts';
import {
  nothingToMake,
  orderItemCount,
  quantitiesOutdated,
  remainingQuantity,
  remainingTotal,
} from '../shared/purchase-remaining.ts';
import { localizedPurchaseMoney, purchaseRate } from '../shared/purchase-view';
import AdminDisclosure from './AdminDisclosure';

export function PurchasedItemImage({
  groups,
  line,
  size = 'base',
}: {
  groups: PurchaseGroup[];
  line: PurchaseView['lines'][number];
  size?: 'small' | 'base';
}) {
  const { t } = useAdminLocale();
  const [now, setNow] = useState(Date.now);
  const candidates = groups.filter(
    (group) =>
      group.productId === line.productId && group.variants.some((variant) => variant.variantId === line.variantId),
  );
  // The retained DTO has no order-line-to-design key. An image is safe only for one matching design.
  const matching = candidates.length === 1 ? candidates : [];
  const deadline = Math.min(
    ...matching.map((group) => Date.parse(group.payloadExpiresAt)).filter((time) => time > now),
  );
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(deadline - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [deadline, now]);
  let src: string | undefined;
  for (const group of matching) {
    if (Date.parse(group.payloadExpiresAt) <= Math.max(now, Date.now())) continue;
    try {
      const geometry = validateGeometry(group.geometry as GeometryV1);
      for (const view of geometry.views) {
        const image = view.variantImages.find((variant) => variant.variantId === line.variantId)?.image ?? view.image;
        src = image ? group.imageUrls[image.revisionId] : undefined;
        if (src) break;
      }
    } catch {
      // Erased or unavailable design metadata has no current-product fallback.
    }
    if (src) break;
  }
  return (
    <s-thumbnail
      src={src}
      alt={src ? t('orders:items.imageAlt', { itemName: line.title ?? t('orders:items.purchasedItem') }) : ''}
      size={size}
    />
  );
}

/** Purchased line values remain distinct from the full order total and Shopify settlement. */
export default function PurchaseItems({ purchase, aside = false }: { purchase: PurchaseView; aside?: boolean }) {
  const { t, formatLocale } = useAdminLocale();
  const products = new Map<string, PurchaseView['lines']>();
  for (const line of purchase.lines) {
    const key = JSON.stringify([line.productId, line.title ?? null]);
    const existing = products.get(key);
    if (existing) existing.push(line);
    else products.set(key, [line]);
  }
  const number = new Intl.NumberFormat(formatLocale);
  const outdated = quantitiesOutdated(purchase);
  const variantLabel = (line: PurchaseView['lines'][number]) =>
    purchasedVariantLabel(line, t('orders:items.variantUnavailable'));
  return (
    <div slot={aside ? 'aside' : undefined} class="purchase-detail-support">
      <s-section heading={t('orders:items.heading')}>
        <s-badge slot="graphic" icon="order" size="large" />
        <s-text slot="accessory" color="subdued">
          {purchase.lines.length
            ? !outdated && orderItemCount(purchase.lines, t, formatLocale)
            : t(purchase.beingMatched ? 'orders:artwork.checking' : 'orders:items.needsVerification')}
        </s-text>
        <s-box padding="base">
          <div class="purchase-items">
            <s-stack gap="base">
              {[...products.entries()].map(([key, lines], index) => {
                const line = lines[0];
                if (!line) return null;
                const variantCount = new Set(lines.map((item) => item.variantId)).size;
                const refunded = lines.reduce((sum, item) => sum + (item.refundedQuantity ?? 0), 0);
                const variants = t('orders:items.variantBreakdown', {
                  count: variantCount,
                  formattedVariantCount: number.format(variantCount),
                  formattedItemCount: formatExactCount(remainingTotal(lines), formatLocale).formatted,
                });
                const breakdown = refunded
                  ? `${variants} (${t('orders:items.refundedCount', { formattedCount: number.format(refunded) })})`
                  : variants;
                const rows = lines.map((item) => (
                  <s-stack key={item.orderLineId} gap="small-300">
                    {lines.length > 1 && variantLabel(item) && <s-text>{variantLabel(item)}</s-text>}
                    <s-grid gridTemplateColumns="minmax(0, 1fr) minmax(0, 1fr)" gap="small" alignItems="center">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text color="subdued">
                          {localizedPurchaseMoney(
                            item.unitPriceMinor,
                            purchase.exponent,
                            purchase.currency,
                            formatLocale,
                          )}
                        </s-text>
                        {!outdated && (
                          <div class="purchase-quantity">
                            <s-stack direction="inline" gap="small-300" alignItems="center">
                              <s-text color="subdued">×</s-text>
                              <s-box
                                background="subdued"
                                borderRadius="small"
                                paddingInline="small-300"
                                minInlineSize="20px"
                              >
                                <s-stack alignItems="center">
                                  <s-text>{number.format(item.quantity)}</s-text>
                                </s-stack>
                              </s-box>
                            </s-stack>
                          </div>
                        )}
                      </s-stack>
                      {!outdated && (
                        <s-stack alignItems="end">
                          <s-text type="strong">
                            {localizedPurchaseMoney(
                              (BigInt(item.unitPriceMinor) * BigInt(item.quantity)).toString(),
                              purchase.exponent,
                              purchase.currency,
                              formatLocale,
                            )}
                          </s-text>
                        </s-stack>
                      )}
                    </s-grid>
                    {(!!item.refundedQuantity || nothingToMake([item])) && (
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        {nothingToMake([item]) ? (
                          <s-badge tone="warning">{t('orders:items.nothingToMake')}</s-badge>
                        ) : (
                          <s-text>
                            {[
                              t('orders:items.refundedCount', {
                                formattedCount: number.format(item.refundedQuantity ?? 0),
                              }),
                              t('orders:items.leftToMake', { formattedCount: number.format(remainingQuantity(item)) }),
                            ].join(' · ')}
                          </s-text>
                        )}
                      </s-stack>
                    )}
                  </s-stack>
                ));
                return (
                  <section key={key} aria-label={line.title ?? t('orders:items.purchasedItem')}>
                    <s-stack gap="small">
                      {index > 0 && <s-divider />}
                      <s-grid gridTemplateColumns="auto minmax(0, 1fr)" gap="small" alignItems="center">
                        <PurchasedItemImage groups={purchase.groups} line={line} size="small" />
                        <s-stack gap="small-300">
                          <s-text type="strong">{line.title ?? t('orders:items.purchasedItemUnavailable')}</s-text>
                          {lines.length === 1 && variantLabel(line) && (
                            <s-text color="subdued">{variantLabel(line)}</s-text>
                          )}
                        </s-stack>
                      </s-grid>
                      {lines.length > 3 && !outdated ? (
                        <AdminDisclosure
                          label={breakdown}
                          actionLabels={{
                            show: t('orders:items.showBreakdown', {
                              breakdown,
                              itemName: line.title ?? t('orders:items.purchasedItem'),
                            }),
                            hide: t('orders:items.hideBreakdown', {
                              breakdown,
                              itemName: line.title ?? t('orders:items.purchasedItem'),
                            }),
                          }}
                        >
                          <s-stack gap="small">{rows}</s-stack>
                        </AdminDisclosure>
                      ) : (
                        rows
                      )}
                    </s-stack>
                  </section>
                );
              })}
              {purchase.lines.length === 0 && !purchase.beingMatched && (
                <s-paragraph>{t('orders:items.empty')}</s-paragraph>
              )}
              {purchase.conversions?.map(({ shopCurrency, shopExponent, shopMinor, rate, minor }) => (
                <s-text key={`${shopMinor}:${rate}`} color="subdued">
                  {t('orders:items.conversion', {
                    storeAmount: localizedPurchaseMoney(shopMinor, shopExponent, shopCurrency, formatLocale),
                    rate: purchaseRate(rate, purchase.currency, formatLocale),
                    paidAmount: localizedPurchaseMoney(minor, purchase.exponent, purchase.currency, formatLocale),
                  })}
                </s-text>
              ))}
            </s-stack>
          </div>
        </s-box>
      </s-section>
    </div>
  );
}
