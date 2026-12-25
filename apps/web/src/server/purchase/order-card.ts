import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { formatExactCount } from '@insignia/ui-localization/core';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import type { OrderCard } from '../../../../../extensions/insignia-order-card/src/order-card.ts';
import { missingDesigns, needsReview } from '../../../../../frontend/admin/src/shared/artwork-status.ts';
import { productionArtworkAvailable } from '../../../../../frontend/admin/src/shared/production-sheet.ts';
import {
  designsToMake,
  nothingToMake,
  quantitiesOutdated,
  remainingTotal,
  variantsToMake,
} from '../../../../../frontend/admin/src/shared/purchase-remaining.ts';

/** The rest is one click away, in Insignia. */
const SHOWN_DESIGNS = 3;

export function unrecordedOrderCard(customized: boolean, locale: string | null): OrderCard {
  const { t } = createAdminTranslator(locale);
  return { message: t(customized ? 'orders:orderCard.notReady' : 'orders:orderCard.notCustomized'), designs: [] };
}

/** The garment photo of the first variant to make, on the first side that has one. */
function garmentPhoto(group: PurchaseGroup): string | undefined {
  const variantId = variantsToMake(group.variants)[0]?.variantId;
  for (const view of (group.geometry as GeometryV1 | null)?.views ?? []) {
    const image = view.variantImages.find((variant) => variant.variantId === variantId)?.image ?? view.image;
    const url = image && group.imageUrls[image.revisionId];
    if (url) return url;
  }
  return undefined;
}

export async function orderCard(
  purchase: PurchaseView,
  locale: string | null,
  logo: (assetId: string) => Promise<string>,
): Promise<OrderCard> {
  const { t, formatLocale } = createAdminTranslator(locale);
  const { purchaseId } = purchase;
  const missing = missingDesigns(purchase);
  if (missing)
    return {
      purchaseId,
      message: t(
        missing === 'beingMatched' ? 'orders:orderCard.notReady' : `orders:purchaseArtwork.verification.${missing}`,
      ),
      designs: [],
    };
  // Its quantities can be wrong, for example after an edit that Insignia can't match to the design.
  if (needsReview(purchase))
    return {
      purchaseId,
      message: `${t('orders:purchaseArtwork.warnings.orderReviewHeading')}. ${t('orders:purchaseArtwork.warnings.orderReviewBody')}`,
      designs: [],
    };
  const making = designsToMake(purchase.groups);
  const designs = making.slice(0, SHOWN_DESIGNS).map(async (group) => {
    const name =
      purchase.lines.find(
        (line) =>
          line.productId === group.productId && group.variants.some(({ variantId }) => variantId === line.variantId),
      )?.title ?? t('orders:purchaseArtwork.design.productUnavailable');
    const sameProduct = purchase.groups.filter(({ productId }) => productId === group.productId);
    const product =
      sameProduct.length > 1
        ? t('orders:purchaseArtwork.design.heading', {
            productName: name,
            formattedNumber: new Intl.NumberFormat(formatLocale).format(sameProduct.indexOf(group) + 1),
          })
        : name;
    const nothing = nothingToMake(group.variants);
    const count = formatExactCount(remainingTotal(group.variants), formatLocale).formatted;
    const photo = garmentPhoto(group);
    const labels = group.presentation?.labels;
    return {
      title: nothing || quantitiesOutdated(purchase) || purchase.quantitiesUnread ? product : `${count} × ${product}`,
      ...(photo && { photo }),
      ...(nothing && { badge: t('orders:items.nothingToMake') }),
      placements: await Promise.all(
        group.placements.map(async (placement, index) => {
          const available = productionArtworkAvailable(group, placement);
          const url =
            available && placement.currentAssetId
              ? await logo(placement.currentAssetId).catch(() => undefined)
              : undefined;
          const expired =
            placement.expired ||
            Date.parse(group.payloadExpiresAt) <= Date.now() ||
            (!!placement.currentExpiresAt && Date.parse(placement.currentExpiresAt) <= Date.now());
          return {
            name:
              labels?.placements?.[placement.id] ??
              t('orders:purchaseArtwork.placement.fallback', {
                formattedNumber: new Intl.NumberFormat(formatLocale).format(index + 1),
              }),
            detail: [
              labels?.methods?.[placement.methodId] ?? t('orders:summary.methodUnavailable'),
              labels?.steps?.[placement.stepId] ?? t('orders:purchaseArtwork.placement.sizeUnavailable'),
            ].join(' · '),
            ...(url && { logo: url }),
            ...(!available &&
              !nothing && {
                badge: t(`orders:purchaseArtwork.placement.status.${expired ? 'unavailable' : 'needed'}`),
              }),
          };
        }),
      ),
    };
  });
  const more = making.length - SHOWN_DESIGNS;
  return {
    purchaseId,
    designs: await Promise.all(designs),
    ...(more > 0 && {
      more: t('orders:orderCard.moreDesigns', {
        count: more,
        formattedCount: new Intl.NumberFormat(formatLocale).format(more),
      }),
    }),
  };
}
