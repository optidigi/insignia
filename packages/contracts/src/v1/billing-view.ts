import { z } from 'zod';

export const MAX_INCLUDED_PRODUCTS = 1000;

const plan = z.strictObject({
  name: z.string().min(1).max(60),
  monthlyAmount: z.string().regex(/^(?:0|[1-9][0-9]{0,5})\.[0-9]{2}$/),
});

const includedPlan = z.strictObject({
  places: z.number().int().positive(),
  productIds: z.array(z.string()),
  /** Published products that aren't for sale. */
  outside: z.number().int().nonnegative(),
  /** The store owner chose them; otherwise they are the best sellers. */
  chosen: z.boolean(),
  /** A chosen product is gone (deleted, or its customization taken off), so there is a place to choose for. */
  deleted: z.boolean(),
});

/** What the monthly plans cost in USD per 30 days, before any discount. */
export const LIST_PRICES = { standard: '49.99', pro: '69.99' } as const;

/** A display never grants new-action eligibility. */
export const BillingViewSchema = z.strictObject({
  status: z.enum(['trial', 'active', 'inactive', 'unavailable']),
  observedAt: z.string().nullable(),
  trialEndsAt: z.string().nullable(),
  currentCycle: z.strictObject({ startTime: z.string(), endTime: z.string() }).nullable(),
  /** Absent from an older server and when Shopify gave none. */
  timeZone: z.string().optional(),
  scheduledCancellation: z.boolean(),
  pendingChange: z.boolean(),
  newActionsAllowed: z.boolean(),
  plan: plan.nullable().optional(),
  pendingPlan: plan.nullable().optional(),
  /** What the store may use, which can differ from its plan. */
  productionTools: z.boolean().optional(),
  setupCopy: z.boolean().optional(),
  /** Absent when the store has no monthly plans. */
  logoLater: z.boolean().optional(),
  /** Absent when no plan has a limit or Shopify didn't answer; without a plan both are null. */
  includedProducts: z
    .strictObject({
      published: z.number().int().nonnegative(),
      canChoose: z.boolean(),
      current: includedPlan.nullable(),
      next: includedPlan.extend({ startsAt: z.string() }).nullable(),
    })
    .optional(),
  standardPrice: z
    .strictObject({ amount: z.literal(LIST_PRICES.standard), currency: z.literal('USD'), intervalDays: z.literal(30) })
    .nullable(),
  recurringPrice: z
    .strictObject({ amount: z.string(), currency: z.string(), billingPeriod: z.enum(['EVERY_30_DAYS', 'ANNUAL']) })
    .nullable(),
  developmentTerms: z.boolean(),
  managementUrl: z.string().nullable(),
});
export type BillingView = z.infer<typeof BillingViewSchema>;

export type IncludedProductsPage = {
  products: { id: string; title: string; imageUrl: string | null; orders: number }[];
  nextCursor: string | null;
  /** Only with the first page. */
  choice?: { total: number; selected: string[]; version: string };
};
