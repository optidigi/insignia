import { z } from 'zod';
import { MerchantDraftSchema, SelectedProductSetupSchema } from './merchant-draft.js';

/** Mirrors apps/web `PUBLISH_ELIGIBILITY_CODES`; a test keeps them equal. */
export const AdminPublishEligibilityCodeSchema = z.enum([
  'PLAN_FEATURE_REQUIRED',
  'LOGO_LATER_PLAN_REQUIRED',
  'FREE_PRODUCT_TAKEN',
  'PUBLICATION_UNAVAILABLE',
  'REQUIRED_MODE_REQUIRED',
  'SHOP_CURRENCY_CHANGED',
  'LEAN_PRICING_INVALID',
  'GIFT_CARD_UNSUPPORTED',
]);

const version = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
const nullableText = z.string().max(4000).nullable();
const optionalImage = z.string().url().nullable();
const methodSetup = z.object({
  methodId: z.string(),
  locations: z.number().int().nonnegative(),
  pricedLocations: z.number().int().nonnegative(),
});
export const AdminCatalogProductSchema = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/),
  title: z.string(),
  status: z.string(),
  isGiftCard: z.literal(true).optional(),
  imageUrl: optionalImage,
  variants: z
    .array(
      z.object({
        id: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]*$/),
        title: z.string(),
        imageUrl: optionalImage,
        selectedOptions: z.array(z.object({ name: z.string(), value: z.string() })),
      }),
    )
    .max(1000),
  variantsTruncated: z.boolean().optional(),
  variantsCount: z
    .object({ count: z.number().int().nonnegative(), precision: z.enum(['EXACT', 'AT_LEAST']) })
    .optional(),
  images: z
    .array(
      z.object({
        id: z.string(),
        url: z.string().url(),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        alt: z.string(),
      }),
    )
    .max(1000)
    .optional(),
  imagesTruncated: z.boolean().optional(),
  options: z
    .array(z.object({ id: z.string(), name: z.string(), values: z.array(z.string()) }))
    .max(3)
    .optional(),
  tags: z.array(z.string()).optional(),
  collections: z.array(z.object({ id: z.string(), title: z.string() })).optional(),
  collectionsTruncated: z.boolean().optional(),
  methodSetup: z.array(methodSetup).optional(),
  configurationSummary: z
    .object({
      state: z.enum(['not_configured', 'draft', 'published']),
      methods: z.array(z.string()).nullable(),
      locations: z.array(z.string()).nullable(),
      draftVersion: version.optional(),
      inEffect: z.boolean().optional(),
    })
    .optional(),
});
export const AdminPublicationStateSchema = z.enum([
  'DRAFT',
  'PUBLISH_REQUESTED',
  'REMOTE_PENDING',
  'ACTIVE',
  'CONFLICT',
  'FAILED',
]);
export const AdminConfigViewSchema = z.object({
  product: AdminCatalogProductSchema,
  /** When a publish can succeed, while a new store's checkout Functions are in their wait. */
  storePreparingUntil: z.iso.datetime().optional(),
  config: z
    .object({
      configId: z.string(),
      installationGeneration: version,
      draftVersion: version,
      draft: MerchantDraftSchema,
      currentShopCurrency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .nullable(),
      publishedSetup: SelectedProductSetupSchema.nullable().optional(),
      publishedCurrency: z.string().optional(),
      publication: z.object({
        state: AdminPublicationStateSchema,
        revisionId: nullableText,
        sourceDraftVersion: version.nullable(),
        requestKey: nullableText,
        quiet: z.boolean().optional(),
        activeRevisionId: nullableText.optional(),
        inEffect: z.boolean().optional(),
        takingOff: z.boolean().optional(),
        reason: nullableText,
        functionReadiness: nullableText,
      }),
      publishEligibility: z.object({
        allowed: z.boolean(),
        reason: nullableText,
        /** Never widen it: pages open since before a release parse this strictly and would fail their whole view. */
        code: z.literal('FREE_PRODUCT_TAKEN').optional(),
        /** A code this page doesn't know reads as none instead of failing the view. */
        refusalCode: AdminPublishEligibilityCodeSchema.optional().catch(undefined),
      }),
    })
    .nullable(),
});
