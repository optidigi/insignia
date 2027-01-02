import { z } from 'zod';
import {
  BUYER_CART_CAPACITY,
  type BuyerCartCapacityExceeded,
  buyerCartCapacityExceeded,
  OBSERVED_CART_LINES,
} from './buyer-cart-capacity.js';
import { CurrencyCodeSchema } from './currency.js';
import { CustomerSelectedSetupSchema } from './customer-artwork.js';
import { MerchantCustomerWordingViewSchema } from './merchant-preferences.js';
import { CustomizationGroupSchema } from './pricing-config.js';

export const BuyerIdSchema = z.string().uuid();
export const BuyerHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const BuyerCapabilitySchema = z
  .string()
  .max(2048)
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
const DesiredGroupSchema = CustomizationGroupSchema.omit({ shopId: true, version: true }).extend({
  productId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  design: CustomizationGroupSchema.shape.design.extend({
    placements: CustomizationGroupSchema.shape.design.shape.placements.max(32),
    options: CustomizationGroupSchema.shape.design.shape.options.max(32),
  }),
});
export const BuyerDesiredGroupSchema = DesiredGroupSchema.extend({
  variants: DesiredGroupSchema.shape.variants.max(BUYER_CART_CAPACITY.variants),
});
export const BuyerDesiredGroupsSchema = z.array(BuyerDesiredGroupSchema).min(1).max(BUYER_CART_CAPACITY.variants);
/** A saved draft may have no sizes or colours yet; quotes, acceptance and renewal require at least one variant. */
export const BuyerDraftGroupSchema = BuyerDesiredGroupSchema.extend({
  variants: z.array(CustomizationGroupSchema.shape.variants.element).max(BUYER_CART_CAPACITY.variants),
});
const CART_CAPACITY_ISSUE = 'BUYER_CART_CAPACITY_EXCEEDED';
type Issue = { code: string; path?: readonly PropertyKey[]; params?: unknown };
function capacityKind(issue: Issue): BuyerCartCapacityExceeded | undefined {
  if (issue.code !== 'custom' || typeof issue.params !== 'object' || issue.params === null) return undefined;
  const params = issue.params as { reason?: unknown; kind?: unknown };
  return params.reason === CART_CAPACITY_ISSUE && (params.kind === 'SIGNED_SET' || params.kind === 'CART_LINES')
    ? params.kind
    : undefined;
}
export function isBuyerCartCapacityIssue(issue: Issue): boolean {
  return capacityKind(issue) !== undefined;
}
/** A bound that a capacity issue always accompanies: too many ordinary lines. */
function impliedByCapacity(issue: Issue): boolean {
  const path = issue.path ?? [];
  return issue.code === 'too_big' && path.length === 2 && path[0] === 'capacity' && path[1] === 'ordinaryLineCount';
}
/** 422 CAPACITY_EXCEEDED only when every issue is the cart capacity or a bound it implies; else a malformed 400. */
export function buyerCartCapacityViolation(issues: readonly Issue[]): BuyerCartCapacityExceeded | undefined {
  const kinds = issues.map(capacityKind).filter((kind) => kind !== undefined);
  if (!kinds.length || !issues.every((issue) => isBuyerCartCapacityIssue(issue) || impliedByCapacity(issue)))
    return undefined;
  return kinds.includes('SIGNED_SET') ? 'SIGNED_SET' : 'CART_LINES';
}
// Not Zod's array .max(): it skips element validation for an oversized cart and would hide malformed input.
export const BuyerDesiredSchema = z
  .strictObject({
    country: z.string().regex(/^[A-Z]{2}$/),
    marketId: z.string().regex(/^(?:gid:\/\/shopify\/Market\/)?[1-9][0-9]{0,19}$/),
    groups: z.array(DesiredGroupSchema).min(1),
    capacity: z.strictObject({
      ordinaryLineCount: z.number().int().min(0).max(BUYER_CART_CAPACITY.cartLines),
      inputBytes: z.number().int().min(0).max(128000),
    }),
  })
  .superRefine((value, context) => {
    const kind = buyerCartCapacityExceeded(value.groups, value.capacity.ordinaryLineCount);
    if (kind)
      context.addIssue({
        code: 'custom',
        path: ['groups'],
        message: 'cart capacity exceeded',
        params: { reason: CART_CAPACITY_ISSUE, kind },
      });
  });
export const BuyerProposalRequestSchema = BuyerDesiredSchema.safeExtend({
  capability: BuyerCapabilitySchema,
  observedFingerprint: z.string().max(2048).optional(),
  /** The server quotes a company's prices only to a page that already has them (minor units per variant). */
  company: z
    .strictObject({
      locationId: z.string().regex(/^[1-9][0-9]{0,18}$/),
      prices: z.record(z.string().regex(/^[1-9][0-9]{0,19}$/), z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/)),
    })
    .optional(),
});
export const BuyerAcceptanceSchema = z.strictObject({
  capability: BuyerCapabilitySchema,
  hash: BuyerHashSchema,
  idempotencyKey: BuyerIdSchema,
});
export const BuyerRenewalSchema = BuyerDesiredSchema.safeExtend({
  capability: BuyerCapabilitySchema,
  idempotencyKey: BuyerIdSchema,
});
export const BuyerDesignSchema = z.strictObject({
  capability: BuyerCapabilitySchema,
  expectedVersion: z.number().int().min(0).max(2147483646),
  group: BuyerDraftGroupSchema,
});
export const BuyerCartBucketSchema = z.strictObject({
  variantId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  quantity: z.number().int().min(1).max(BUYER_CART_CAPACITY.quantity),
  properties: z.record(z.string().max(128), z.string().max(2048)),
});
export const BuyerConfirmationSchema = z.strictObject({
  capability: BuyerCapabilitySchema,
  fingerprint: z.string().max(2048),
  vector: z.array(BuyerCartBucketSchema).max(BUYER_CART_CAPACITY.variants),
});
export const BuyerCartStateSchema = z.strictObject({
  capability: BuyerCapabilitySchema,
  lines: z
    .array(
      z.strictObject({
        key: z.string().max(256),
        variantId: z.string().regex(/^[1-9][0-9]{0,19}$/),
        quantity: z.number().int().min(1).max(BUYER_CART_CAPACITY.quantity),
        properties: z.record(
          z.string().max(128),
          z.union([z.string().max(2048), z.number().finite(), z.boolean(), z.null()]),
        ),
        sellingPlan: z.string().nullable(),
      }),
    )
    .max(OBSERVED_CART_LINES),
});
export type BuyerDesired = z.infer<typeof BuyerDesiredSchema>;
export type BuyerProposalRequest = z.infer<typeof BuyerProposalRequestSchema>;
export type BuyerDesiredGroup = z.infer<typeof BuyerDesiredGroupSchema>;
export type BuyerDraftGroup = z.infer<typeof BuyerDraftGroupSchema>;

const label = z.string().min(1).max(256);
const choice = z.strictObject({ id: z.string().min(1).max(128), label });
const minor = z
  .string()
  .max(20)
  .regex(/^(0|[1-9][0-9]*)$/);
export const BuyerEligibilitySchema = z.strictObject({
  productId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  /** False: the product has no effective required publication and keeps its theme purchase controls. */
  configured: z.boolean(),
});
export const BUYER_ELIGIBILITY_BATCH_MAX = 50;
/** A product whose read failed is left out; a client treats it as unknown, never as ordinary. */
export const BuyerEligibilityBatchSchema = z.strictObject({
  products: z.array(BuyerEligibilitySchema).min(1).max(BUYER_ELIGIBILITY_BATCH_MAX),
});
export const BuyerConfigSchema = z.strictObject({
  version: z.literal('m7-config-v1'),
  productId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  /** Only with `company=1`, when checkout can sell at a company's own prices: the storefront reads them from
   * this product's page. */
  handle: z.string().min(1).max(255).optional(),
  revisionId: z.string().min(1).max(128),
  contentHash: BuyerHashSchema,
  methods: z.array(choice).max(32),
  placements: z
    .array(
      choice.extend({
        allowedMethodIds: z.array(z.string().max(128)).max(32),
        allowedStepIds: z.array(z.string().max(128)).max(32),
        logoLaterAllowed: z.boolean(),
      }),
    )
    .max(32),
  steps: z.array(choice).max(64),
  options: z.array(choice.extend({ values: z.array(choice).max(64) })).max(32),
  variants: z
    .array(
      choice.extend({
        available: z.boolean(),
        selectedOptions: z
          .array(
            z.strictObject({
              name: z.string().min(1).max(200),
              value: z.string().min(1).max(200),
              swatch: z.strictObject({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).optional(),
            }),
          )
          .max(3)
          .optional(),
        baseUnitMinor: minor.optional(),
      }),
    )
    .max(250),
  selectedSetup: CustomerSelectedSetupSchema.optional(),
  wording: MerchantCustomerWordingViewSchema.optional(),
  /** The shopper's currency, despite the name: a live storefront version may not know another one. */
  shopCurrency: CurrencyCodeSchema.optional(),
  title: label.optional(),
  decorationPrices: z
    .array(
      z.strictObject({
        placementId: z.string().max(128),
        methodId: z.string().max(128),
        stepId: z.string().max(128),
        minor,
      }),
    )
    .max(32768)
    .optional(),
  geometry: z.unknown(),
  imageUrls: z.record(z.string().max(128), z.url().max(4096)),
  /** Only with `limits=1`, which the pages of releases 47 and 55 send: without an answer they take 32 lines. */
  cartCapacity: z.strictObject({ variants: z.int(), quantity: z.int(), cartLines: z.int() }).optional(),
  ready: z.boolean(),
});
export const BuyerSessionSchema = z.strictObject({
  capability: BuyerCapabilitySchema,
  sessionId: BuyerIdSchema,
  expiresAt: z.iso.datetime(),
});
const customizedQuantity = z
  .number()
  .int()
  .min(1)
  .max(BUYER_CART_CAPACITY.variants * BUYER_CART_CAPACITY.quantity);
export const BuyerProposalSchema = z.strictObject({
  proposalId: BuyerIdSchema,
  hash: BuyerHashSchema,
  expiresAt: z.iso.datetime(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(3),
  customizedQuantity,
  totalMinor: minor,
  groups: z
    .array(
      z.strictObject({
        productId: z.string().max(128),
        canonicalIdentitySha256: BuyerHashSchema.optional(),
        selection: BuyerDesiredGroupSchema.optional(),
        quantity: customizedQuantity,
        setupMinor: minor,
        customizationUnitMinor: z
          .string()
          .max(21)
          .regex(/^(0|-?[1-9][0-9]*)$/),
        baseTotalMinor: minor,
        totalMinor: minor,
      }),
    )
    .min(1)
    .max(BUYER_CART_CAPACITY.variants),
  changedGroups: z.array(BuyerHashSchema).max(BUYER_CART_CAPACITY.variants),
});
export const BuyerAcceptedCartSchema = z.strictObject({
  quoteId: BuyerIdSchema,
  setId: BuyerIdSchema,
  validThroughDay: z.number().int(),
  applicationId: BuyerIdSchema,
  buckets: z.array(BuyerCartBucketSchema).min(1).max(BUYER_CART_CAPACITY.variants),
  desired: BuyerDesiredGroupsSchema,
});
export const BuyerCartRestorationSchema = z.strictObject({
  groups: z.array(BuyerDesiredGroupSchema).max(BUYER_CART_CAPACITY.variants),
  quoteId: BuyerIdSchema.optional(),
  repairRequired: z.boolean(),
  /** Unchanged but past its valid-through day: renewal may restore it. */
  renewable: z.boolean().optional(),
  labels: z.record(z.string().max(128), label).optional(),
});
/** keep: this session can sign it again. gone: checkout refuses it and this session can't renew it.
 * named: anything else that can't be kept, also when the server isn't sure. */
export const BUYER_CART_ITEM_STATES = ['keep', 'gone', 'named'] as const;
/** Only on request: an older browser refuses these fields and would take a partial answer as the whole. */
export const BuyerCartItemsSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        key: z.string().max(256),
        state: z.enum(BUYER_CART_ITEM_STATES),
        /** Only for this session's own newest set. */
        group: z
          .number()
          .int()
          .min(0)
          .max(BUYER_CART_CAPACITY.variants - 1)
          .optional(),
      }),
    )
    .max(OBSERVED_CART_LINES),
  groups: z.array(BuyerDesiredGroupSchema).max(BUYER_CART_CAPACITY.variants),
  labels: z.record(z.string().max(128), label).optional(),
  quoteId: BuyerIdSchema.optional(),
  /** Only the validity of the whole cart lapsed, and its artwork lasts as long as new prices would. */
  renewable: z.boolean(),
});
export type BuyerCartItems = z.infer<typeof BuyerCartItemsSchema>;
/** A server that doesn't know it answers for the whole cart. */
export const BUYER_CART_ITEMS_QUERY = 'items=1';
export const BuyerConfirmationResultSchema = z.strictObject({
  id: BuyerIdSchema,
  status: z.enum(['APPLIED', 'REVIEW_REQUIRED']),
});
export const BuyerDesignResultSchema = z.strictObject({
  id: BuyerIdSchema,
  version: z.number().int().positive(),
  value: BuyerDraftGroupSchema,
});
export const BuyerDesignRestoreRequestSchema = z.strictObject({ capability: BuyerCapabilitySchema });
export const BuyerDesignRestorationSchema = BuyerDesignResultSchema.extend({
  expiresAt: z.iso.datetime(),
  compatibility: z.enum([
    'current',
    'publication-changed',
    'choice-unavailable',
    'configuration-unavailable',
    'legacy',
  ]),
  retained: z
    .strictObject({
      revisionId: z.string().min(1).max(128),
      contentHash: BuyerHashSchema,
      selectedSetup: CustomerSelectedSetupSchema,
      geometry: z.unknown(),
      imageUrls: z.record(
        z.string().min(1).max(128),
        z.url().refine((value) => value.startsWith('https://')),
      ),
    })
    .nullable(),
});
/** Geometry is validated by the visualizer. */
export function parseBuyerResponse(route: string, value: unknown): unknown {
  if (route === 'eligibility')
    return value !== null && typeof value === 'object' && 'products' in value
      ? BuyerEligibilityBatchSchema.parse(value)
      : BuyerEligibilitySchema.parse(value);
  if (route === 'config') return BuyerConfigSchema.parse(value);
  if (route === 'sessions') return BuyerSessionSchema.parse(value);
  if (route === 'quote-proposals') return BuyerProposalSchema.parse(value);
  if (/^(?:quote-proposals\/[a-f0-9-]+\/accept|quotes\/[a-f0-9-]+\/renew)$/.test(route))
    return BuyerAcceptedCartSchema.parse(value);
  if (route === 'cart-state')
    return value !== null && typeof value === 'object' && 'items' in value
      ? BuyerCartItemsSchema.parse(value)
      : BuyerCartRestorationSchema.parse(value);
  if (/^cart-applications\/[a-f0-9-]+\/confirm$/.test(route)) return BuyerConfirmationResultSchema.parse(value);
  if (/^designs\/[a-f0-9-]+\/restore$/.test(route)) return BuyerDesignRestorationSchema.parse(value);
  if (/^designs\/[a-f0-9-]+$/.test(route)) return BuyerDesignResultSchema.parse(value);
  throw new Error('Unknown buyer response');
}
