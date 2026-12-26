import { z } from 'zod';
import { ARTWORK_MAX_BYTES } from './artwork-file.js';
import { MerchantPresentationSchema } from './merchant-draft.js';

const id = z.string().min(1).max(128);
const date = z.iso.datetime({ offset: true });
const minor = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .max(20);
const line = z.strictObject({
  orderLineId: id,
  title: z.string().min(1).max(512).nullable().optional(),
  variantTitle: z.string().min(1).max(512).nullable().optional(),
  productId: id,
  variantId: id,
  /** Of an edited order (`orderEditedAt`), what Shopify counts now: 0 when it was removed. */
  quantity: z.number().int().nonnegative(),
  /** How many of `quantity` refunds or removals took off again; absent for none. */
  refundedQuantity: z.number().int().positive().optional(),
  unitPriceMinor: minor,
});
export const PurchasePlacementSchema = z.strictObject({
  id,
  methodId: id,
  stepId: id,
  position: z
    .strictObject({ xMicros: z.number().int().min(0).max(1000000), yMicros: z.number().int().min(0).max(1000000) })
    .optional(),
  originalArtwork: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('revision'), revisionId: id }),
    z.strictObject({ kind: z.literal('deferred'), intentId: id }),
  ]),
  currentAssetId: id.nullable(),
  currentExpiresAt: date.nullable(),
  expired: z.boolean(),
  /** Only answered to `pixels=1`: an older page refuses an unknown field. Never of a vector file. */
  pixels: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
});
export const PurchaseGroupSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  productId: id,
  configRevisionId: id,
  variants: z
    .array(
      z.strictObject({
        variantId: id,
        quantity: z.number().int().nonnegative(),
        refundedQuantity: z.number().int().positive().optional(),
      }),
    )
    .max(32),
  placements: z.array(PurchasePlacementSchema).max(32),
  geometry: z.unknown().nullable(),
  presentation: MerchantPresentationSchema.nullable(),
  imageUrls: z
    .record(
      id,
      z.url().refine((value) => value.startsWith('https://')),
    )
    .default({}),
  payloadExpiresAt: date,
});
const shopTimeZone = z
  .string()
  .min(1)
  .max(128)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  });

/** Shown, never kept or interpreted. */
export const OrderFulfillmentStatusSchema = z.enum([
  'FULFILLED',
  'FULFILLMENT_NOT_REQUIRED',
  'IN_PROGRESS',
  'ON_HOLD',
  'OPEN',
  'PARTIALLY_FULFILLED',
  'PENDING_FULFILLMENT',
  'REQUEST_DECLINED',
  'RESTOCKED',
  'SCHEDULED',
  'UNFULFILLED',
]);
export type OrderFulfillmentStatus = z.infer<typeof OrderFulfillmentStatusSchema>;

export const ORDER_NOTE_MAX = 5000;
export const PurchaseViewSchema = z.strictObject({
  version: z.literal('m8-purchase-v1'),
  purchaseId: z.string().uuid(),
  orderId: id,
  orderName: z.string().min(1).max(512).nullable().optional(),
  orderCreatedAt: date,
  isTest: z.boolean().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(3),
  originalTotalMinor: minor,
  /** Only when Shopify's amounts add up to the total; `taxMinor` is absent when the prices include tax. */
  charged: z
    .strictObject({ itemsMinor: minor, discountMinor: minor, shippingMinor: minor, taxMinor: minor.optional() })
    .optional(),
  /** Orders list only: Shopify's total now; absent when Shopify gave no answer. */
  currentTotalMinor: minor.optional(),
  firstPaidAt: date.nullable(),
  financialStatus: z.string().max(80),
  fulfillmentStatus: OrderFulfillmentStatusSchema.optional(),
  cancelledAt: date.nullable(),
  exceptions: z.array(z.string().max(160)).max(128),
  canUploadArtwork: z.boolean().optional(),
  canShareCustomerArtwork: z.boolean().optional(),
  artworkVersion: z.number().int().nonnegative(),
  artworkState: z.enum(['PENDING_ARTWORK', 'READY', 'ARTWORK_LOCKED', 'ERASED']),
  refunds: z
    .array(
      z.strictObject({
        refundId: id,
        occurredAt: date,
        currency: z.string().regex(/^[A-Z]{3}$/),
        amountMinor: minor,
        lines: z
          .array(z.strictObject({ lineId: id, quantity: z.number().int().nonnegative(), amountMinor: minor }))
          .max(250),
      }),
    )
    .max(250),
  lines: z.array(line).max(250),
  /** Absent when the shopper paid in the store's currency. */
  conversions: z
    .array(
      z.strictObject({
        shopCurrency: z.string().regex(/^[A-Z]{3}$/),
        shopExponent: z.number().int().min(0).max(3),
        shopMinor: minor,
        rate: z
          .string()
          .regex(/^[0-9]+(?:\.[0-9]+)?$/)
          .max(80),
        minor,
      }),
    )
    .max(1000)
    .optional(),
  groups: z.array(PurchaseGroupSchema).max(128),
  artworkEvents: z
    .array(
      z.strictObject({
        eventId: id,
        version: z.number().int().positive(),
        kind: z.enum(['ATTACH', 'LOCK']),
        groupIndex: z.number().int().nonnegative().nullable(),
        placementId: id.nullable(),
        assetId: id.nullable(),
        expiresAt: date.nullable(),
        erasedAt: date.nullable(),
      }),
    )
    .max(1000),
  /** The designs belonged to an ended installation, and the uninstall deleted them. */
  erasedByUninstall: z.literal(true).optional(),
  priceDiffers: z.literal(true).optional(),
  /** The design was already deleted when the order was matched to it. */
  recordedWithoutDesign: z.literal(true).optional(),
  /** null: edited, but the current quantities could not be read; the stored ones are outdated and not to be shown. */
  orderEditedAt: date.nullable().optional(),
  /** Shopify did not confirm what is left to make, so there is no production sheet. */
  quantitiesUnread: z.literal(true).optional(),
  /** Never stored; null when unreadable. Only answered to `note=1`: an older page refuses an unknown field. */
  orderNote: z.string().max(ORDER_NOTE_MAX).nullable().optional(),
  /** Not matched to its design yet, but the next automatic read still can. */
  beingMatched: z.literal(true).optional(),
  timeZone: shopTimeZone.optional(),
});
export const PurchaseListViewSchema = z.strictObject({
  version: z.literal('m8-purchase-list-v1'),
  items: z.array(PurchaseViewSchema).max(100),
  nextCursor: z.string().uuid().nullable(),
  timeZone: shopTimeZone.optional(),
  lookingForOrders: z.literal(true).optional(),
});
export const PurchaseAttachmentSchema = z.strictObject({
  expectedVersion: z.number().int().nonnegative(),
  groupIndex: z.number().int().nonnegative(),
  placementId: id,
  assetId: z.string().uuid(),
});
export const PurchasePrivateUrlSchema = z.strictObject({
  url: z.url().refine((value) => value.startsWith('https://')),
  expiresAt: date,
  aspectRatio: z.number().finite().positive().optional(),
});
export type PurchaseView = z.infer<typeof PurchaseViewSchema>;
export type PurchaseGroup = z.infer<typeof PurchaseGroupSchema>;

export const PurchaseOriginalDownloadSchema = PurchasePrivateUrlSchema.extend({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive().max(ARTWORK_MAX_BYTES),
  contentType: z.enum(['image/png', 'image/jpeg', 'image/svg+xml']),
});
export const PurchaseListQuerySchema = z
  .object({
    before: z.string().uuid().nullable().default(null),
    limit: z.number().int().min(1).max(50).default(20),
    sort: z.enum(['date-asc', 'date-desc']).optional(),
    q: z.string().max(128).optional(),
    artwork: z.enum(['all', 'needed', 'complete', 'unavailable']).optional(),
    createdFrom: date.optional(),
    createdBefore: date.optional(),
  })
  .strict()
  .refine(
    (input) =>
      !input.createdFrom || !input.createdBefore || Date.parse(input.createdFrom) <= Date.parse(input.createdBefore),
    'Invalid date range',
  );
export type PurchaseListQuery = z.infer<typeof PurchaseListQuerySchema>;
export const PurchaseStatisticsSchema = z
  .object({
    version: z.literal('purchase-statistics-v1'),
    timeZone: z.string().min(1).max(128),
    periodDays: z.literal(30),
    observedAt: date,
    available: z.boolean(),
    series: z
      .array(
        z
          .object({
            day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            orders: minor,
            items: minor,
            productIds: z.array(id),
          })
          .strict(),
      )
      .max(60),
  })
  .strict();
export type PurchaseStatistics = z.infer<typeof PurchaseStatisticsSchema>;
