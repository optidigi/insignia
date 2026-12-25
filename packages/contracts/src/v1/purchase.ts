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
  /** As ordered. Of an edited order (`orderEditedAt`) what Shopify counts now, so 0 when it was removed. */
  quantity: z.number().int().nonnegative(),
  /** How many of `quantity` refunds or removals took off the order again; absent for none. */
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
  /**
   * The current file's own size, never of a vector file. Only in an answer to `pixels=1`: a page from before this
   * refuses an unknown field.
   */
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

/** Shopify's own status of an order's shipping (`Order.displayFulfillmentStatus`); shown, never kept or interpreted. */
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

/** The most of an order note that leaves the server; a sheet shows far less. */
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
  /**
   * What makes up `originalTotalMinor`: the items before discounts, less the discount, plus shipping and tax. The order
   * detail only, and only when Shopify's amounts add up to it; `taxMinor` is absent when the prices include tax.
   */
  charged: z
    .strictObject({ itemsMinor: minor, discountMinor: minor, shippingMinor: minor, taxMinor: minor.optional() })
    .optional(),
  /** The orders list only: Shopify's total now, after order edits; absent when Shopify gave no answer. */
  currentTotalMinor: minor.optional(),
  firstPaidAt: date.nullable(),
  financialStatus: z.string().max(80),
  /** The orders list only; absent when Shopify gave no answer or a status this version doesn't know. */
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
  /** How the ordered surcharges became the shopper's currency; absent when that is the store's own. */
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
  /** The designs were deleted by an uninstall: they belong to an installation of this shop that has ended. */
  erasedByUninstall: z.literal(true).optional(),
  /** The order charges another unit price than the shopper accepted: staff or Shopify changed it in a draft. */
  priceDiffers: z.literal(true).optional(),
  /** The design was already deleted when the order was matched to it, so this order never had one. */
  recordedWithoutDesign: z.literal(true).optional(),
  /**
   * When staff last edited the order in Shopify; its quantities are then Shopify's current ones. null when it was edited
   * but those could not be read: the quantities are then outdated and not to be shown.
   */
  orderEditedAt: date.nullable().optional(),
  /** Shopify did not confirm what is left to make, so there is no production sheet. The order detail read only. */
  quantitiesUnread: z.literal(true).optional(),
  /**
   * The customer's order note, read from Shopify for a production sheet and never stored; empty when there is none, null
   * when it could not be read. Only in an answer to `note=1`: a page from before the note refuses an unknown field.
   */
  orderNote: z.string().max(ORDER_NOTE_MAX).nullable().optional(),
  /** Not matched to its design yet, but the next automatic read still can; it has no lines or designs until then. */
  beingMatched: z.literal(true).optional(),
  /** The shop's IANA time zone, on the order detail read only; times show in it (UTC when absent). */
  timeZone: shopTimeZone.optional(),
});
export const PurchaseListViewSchema = z.strictObject({
  version: z.literal('m8-purchase-list-v1'),
  items: z.array(PurchaseViewSchema).max(100),
  nextCursor: z.string().uuid().nullable(),
  timeZone: shopTimeZone.optional(),
  /** The first order read after an installation has not finished, so recent orders may still be missing. */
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
