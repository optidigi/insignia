import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import {
  type AdminLocaleSnapshot,
  type AdminMessage,
  adminMessage,
  createAdminTranslator,
} from '@insignia/ui-localization/admin';
import { formatMoney } from '@insignia/ui-localization/money';
import { centimetres, fitSize, lowResolution } from '@insignia/visualizer/fit';
import { formatOrderEditedDate } from './purchase-presentation.ts';
import { amountRefunded, nothingToMake, refundsSettled } from './purchase-remaining.ts';

const english = createAdminTranslator('en');

export type ExportMessage = Extract<AdminMessage, { key: `exports:${string}` }>;

export function productionArtworkSize(
  step: { physicalMm?: { width: number; height: number } } | undefined,
  artworkRatio: number | undefined,
  { t, formatLocale }: Pick<AdminLocaleSnapshot, 't' | 'formatLocale'>,
): string | null {
  if (!step?.physicalMm || !artworkRatio) return null;
  const size = centimetres(fitSize(step.physicalMm, artworkRatio), formatLocale);
  return size && t('exports:productionSheet.pdf.artworkSize', { size });
}

export function lowResolutionPixels(
  step: { physicalMm?: { width: number; height: number } } | undefined,
  pixels: PurchaseGroup['placements'][number]['pixels'],
  { t, formatLocale }: Pick<AdminLocaleSnapshot, 't' | 'formatLocale'>,
): string | null {
  const needed = lowResolution(pixels, step?.physicalMm);
  if (!pixels || !needed) return null;
  const number = new Intl.NumberFormat(formatLocale);
  return t('orders:purchaseArtwork.placement.lowResolutionPixels', {
    width: number.format(pixels.width),
    height: number.format(pixels.height),
    neededWidth: number.format(needed.width),
    neededHeight: number.format(needed.height),
  });
}

export type ProductionSheetErrorCode =
  | 'orderDetailsUnverified'
  | 'designDetailsExpired'
  | 'quantitiesUnverified'
  | 'quantitiesUnread'
  | 'budgetInvalid'
  | 'geometryMissing'
  | 'placementDetailsMissing'
  | 'artworkExpired'
  | 'imageUnavailable'
  | 'imageDataTooLarge'
  | 'imageDimensionsUnsupported'
  | 'imageCountExceeded'
  | 'renderUnavailable'
  | 'pageBudgetExceeded'
  | 'imageEncodeFailed'
  | 'imageBudgetExceeded'
  | 'artworkLoadFailed'
  | 'garmentImageUnavailable'
  | 'garmentImageLoadFailed'
  | 'placementPreviewUnavailable'
  | 'orderChanged'
  | 'artworkExpiredRetry'
  | 'prepareFailed'
  | 'downloadUnavailable'
  | 'returnedOrderUnverified'
  | 'selectionRange'
  | 'batchFull'
  | 'orderExceedsBatch'
  | 'noReadyOrders'
  | 'orderChangedSupplied'
  | 'orderChangedGenerated';

export class ProductionSheetError extends Error {
  readonly code: ProductionSheetErrorCode;
  readonly displayMessage: ExportMessage;
  readonly retryable: boolean;

  constructor(code: ProductionSheetErrorCode, displayMessage: ExportMessage, options: { retryable?: boolean } = {}) {
    super(english.message(displayMessage));
    this.name = 'ProductionSheetError';
    this.code = code;
    this.displayMessage = displayMessage;
    this.retryable = options.retryable ?? false;
  }
}

export type ProductionOrderReference =
  | { readonly kind: 'merchant-name'; readonly name: string }
  | { readonly kind: 'shopify-number'; readonly name: string }
  | { readonly kind: 'generated'; readonly orderNumber: string };

export function productionOrderReference(
  purchase: Pick<PurchaseView, 'orderName' | 'orderId' | 'purchaseId'>,
): ProductionOrderReference {
  if (purchase.orderName !== null && purchase.orderName !== undefined) {
    return purchase.orderName.startsWith('#')
      ? { kind: 'shopify-number', name: purchase.orderName }
      : { kind: 'merchant-name', name: purchase.orderName };
  }
  return {
    kind: 'generated',
    orderNumber: purchase.orderId.match(/^gid:\/\/shopify\/Order\/(\d+)$/)?.[1] ?? purchase.purchaseId,
  };
}

export function productionOrderMessage(
  purchase: Pick<PurchaseView, 'orderName' | 'orderId' | 'purchaseId'>,
): ExportMessage {
  const reference = productionOrderReference(purchase);
  switch (reference.kind) {
    case 'merchant-name':
      return adminMessage('exports:orders.suppliedName', { orderName: reference.name });
    case 'shopify-number':
      return adminMessage('exports:orders.suppliedNumberContext', { orderName: reference.name });
    case 'generated':
      return adminMessage('exports:orders.generatedName', { orderNumber: reference.orderNumber });
  }
}

export function productionSheetOrderMessage(
  purchase: Pick<PurchaseView, 'orderName' | 'orderId' | 'purchaseId'>,
): ExportMessage {
  const reference = productionOrderReference(purchase);
  if (reference.kind === 'shopify-number')
    return adminMessage('exports:orders.suppliedName', { orderName: reference.name });
  return productionOrderMessage(purchase);
}

export function productionOrderName(purchase: Pick<PurchaseView, 'orderName' | 'orderId' | 'purchaseId'>): string {
  const reference = productionOrderReference(purchase);
  if (reference.kind === 'generated') return `Order ${reference.orderNumber}`;
  return reference.name;
}

export const productionSheetOrderPath = (purchaseId: string): string =>
  `/api/purchases/v1/${encodeURIComponent(purchaseId)}?note=1&pixels=1`;

export function productionSheetIdentity({ orderNote: _note, ...purchase }: PurchaseView): string {
  // Signed URLs rotate on every read, so they are left out; revision IDs are in the geometry.
  return JSON.stringify({
    ...purchase,
    groups: purchase.groups.map(({ imageUrls: _urls, ...group }) => ({
      ...group,
      placements: group.placements.map(({ pixels: _pixels, ...placement }) => placement),
    })),
  });
}

/** An order note that can't be read never makes a finished sheet out of date. */
export function productionSheetChanged(printed: PurchaseView, now: PurchaseView): boolean {
  return (
    productionSheetIdentity(printed) !== productionSheetIdentity(now) ||
    (typeof printed.orderNote === 'string' && typeof now.orderNote === 'string' && printed.orderNote !== now.orderNote)
  );
}

/** Design vectors are authoritative; line matching only checks completeness, never joins. */
export function assertProductionSheetAvailable(purchase: PurchaseView, now = Date.now()): void {
  if (!purchase.lines.length || !purchase.groups.length || purchase.exceptions.length)
    throw new ProductionSheetError(
      'orderDetailsUnverified',
      adminMessage('exports:productionSheet.errors.orderDetailsUnverified'),
    );
  if (purchase.quantitiesUnread)
    throw new ProductionSheetError(
      'quantitiesUnread',
      adminMessage('exports:productionSheet.errors.quantitiesUnread'),
      { retryable: true },
    );
  if (purchase.groups.some((group) => Date.parse(group.payloadExpiresAt) <= now))
    throw new ProductionSheetError(
      'designDetailsExpired',
      adminMessage('exports:productionSheet.errors.designDetailsExpired'),
    );
  const quantities = (entries: { productId: string; variantId: string; quantity: number }[]) => {
    const result = new Map<string, bigint>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.productId, entry.variantId]);
      result.set(key, (result.get(key) ?? 0n) + BigInt(entry.quantity));
    }
    return result;
  };
  const lines = quantities(purchase.lines);
  const designs = quantities(
    purchase.groups.flatMap((group) => group.variants.map((variant) => ({ ...variant, productId: group.productId }))),
  );
  if (lines.size !== designs.size || [...lines].some(([key, quantity]) => designs.get(key) !== quantity))
    throw new ProductionSheetError(
      'quantitiesUnverified',
      adminMessage('exports:productionSheet.errors.quantitiesUnverified'),
    );
}

export function productionArtworkAvailable(
  group: PurchaseGroup,
  placement: PurchaseGroup['placements'][number],
  now = Date.now(),
): boolean {
  return (
    Date.parse(group.payloadExpiresAt) > now &&
    !!placement.currentAssetId &&
    !placement.expired &&
    !!placement.currentExpiresAt &&
    Date.parse(placement.currentExpiresAt) > now
  );
}

type ProductionWarningCode =
  | 'orderCancelled'
  | 'orderEdited'
  | 'amountRefunded'
  | 'paymentReview'
  | 'testOrder'
  | 'testStatusUnknown'
  | 'orderDetailsUnverified'
  | 'artworkNeeded'
  | 'placementPreviewUnavailable';

export interface ProductionWarning {
  readonly code: ProductionWarningCode;
  readonly tone: 'caution' | 'informational';
  readonly message: ExportMessage;
  readonly archiveMessage: ExportMessage | null;
}

/** An `archive` has no counts, so a design with nothing left keeps the payment warning. Refunds don't change edited
 * counts; after money went back only `PAID` clears the check. */
export function productionOrderWarnings(
  purchase: PurchaseView,
  archive = false,
  formatLocale = 'en',
): ProductionWarning[] {
  const removedInArchive = archive && purchase.groups.some((group) => nothingToMake(group.variants));
  const paid =
    // `null`: edited, but its counts couldn't be read, so an archive can't tell whether a design was removed.
    purchase.orderEditedAt !== undefined
      ? purchase.orderEditedAt !== null &&
        purchase.financialStatus === 'PAID' &&
        purchase.refunds.every((refund) => refund.amountMinor === '0') &&
        !removedInArchive
      : purchase.refunds.length > 0
        ? !!purchase.firstPaidAt && refundsSettled(purchase) && !removedInArchive
        : purchase.financialStatus === 'PAID';
  const warnings: ProductionWarning[] = [
    ...(purchase.orderEditedAt
      ? [
          {
            code: 'orderEdited',
            tone: 'informational',
            message: adminMessage('exports:productionSheet.warnings.orderEdited', {
              date: formatOrderEditedDate(formatLocale, purchase.orderEditedAt, purchase.timeZone),
            }),
            archiveMessage: null,
          } satisfies ProductionWarning,
        ]
      : []),
    ...(purchase.cancelledAt
      ? [
          {
            code: 'orderCancelled',
            tone: 'caution',
            message: adminMessage('exports:productionSheet.warnings.orderCancelled'),
            archiveMessage: adminMessage('exports:artworkArchive.warnings.orderCancelled'),
          } satisfies ProductionWarning,
        ]
      : []),
    ...(!paid
      ? [
          {
            code: 'paymentReview',
            tone: 'caution',
            message: adminMessage('exports:productionSheet.warnings.paymentReview'),
            archiveMessage: adminMessage('exports:artworkArchive.warnings.paymentReview'),
          } satisfies ProductionWarning,
        ]
      : []),
    ...(purchase.isTest === true
      ? [
          {
            code: 'testOrder',
            tone: 'informational',
            message: adminMessage('exports:productionSheet.warnings.testOrder'),
            archiveMessage: null,
          } satisfies ProductionWarning,
        ]
      : purchase.isTest === null
        ? [
            {
              code: 'testStatusUnknown',
              tone: 'caution',
              message: adminMessage('exports:productionSheet.warnings.testStatusUnknown'),
              archiveMessage: adminMessage('exports:artworkArchive.warnings.testStatusUnknown'),
            } satisfies ProductionWarning,
          ]
        : []),
    ...(purchase.exceptions.length
      ? [
          {
            code: 'orderDetailsUnverified',
            tone: 'caution',
            message: adminMessage('exports:productionSheet.warnings.orderDetailsUnverified'),
            archiveMessage: adminMessage('exports:artworkArchive.warnings.orderDetailsUnverified'),
          } satisfies ProductionWarning,
        ]
      : []),
    ...(purchase.groups.some(
      (group) =>
        !nothingToMake(group.variants) &&
        group.placements.some((placement) => !productionArtworkAvailable(group, placement)),
    )
      ? [
          {
            code: 'artworkNeeded',
            tone: 'caution',
            message: adminMessage('exports:productionSheet.warnings.artworkNeeded'),
            archiveMessage: adminMessage('exports:artworkArchive.warnings.artworkNeeded'),
          } satisfies ProductionWarning,
        ]
      : []),
  ];
  const refunded = amountRefunded(purchase.refunds);
  if (refunded && !warnings.some(({ tone }) => tone === 'caution'))
    warnings.push({
      code: 'amountRefunded',
      tone: 'informational',
      message: adminMessage('exports:productionSheet.warnings.amountRefunded', {
        amount: formatMoney(refunded.minor, {
          currency: refunded.currency,
          exponent: purchase.exponent,
          locale: formatLocale,
        }),
      }),
      archiveMessage: null,
    });
  return warnings;
}

/** A placement can't be drawn: hold the order. The refunded amount is only named when nothing holds it. */
export function holdForPlacements(warnings: ProductionWarning[]): ProductionWarning[] {
  if (warnings.some(({ code }) => code === 'placementPreviewUnavailable')) return warnings;
  return [
    ...warnings.filter(({ code }) => code !== 'amountRefunded'),
    {
      code: 'placementPreviewUnavailable',
      tone: 'caution',
      message: adminMessage('exports:productionSheet.warnings.placementPreviewUnavailable'),
      archiveMessage: adminMessage('exports:artworkArchive.warnings.placementPreviewUnavailable'),
    },
  ];
}
