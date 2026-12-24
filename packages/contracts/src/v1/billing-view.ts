import { z } from 'zod';

/** The highest number of customizable products a plan with a limit can have. */
export const MAX_INCLUDED_PRODUCTS = 1000;

const plan = z.strictObject({
  name: z.string().min(1).max(60),
  monthlyAmount: z.string().regex(/^(?:0|[1-9][0-9]{0,5})\.[0-9]{2}$/),
});

const includedPlan = z.strictObject({
  /** The plan's number of customizable products. */
  places: z.number().int().positive(),
  /** Product numbers that are for sale on this plan. */
  productIds: z.array(z.string()),
  /** Published products that aren't. */
  outside: z.number().int().nonnegative(),
  /** The store owner chose them; otherwise they are the best sellers. */
  chosen: z.boolean(),
  /** A chosen product was deleted in Shopify since, or its customization taken off: there is a place to choose for. */
  deleted: z.boolean(),
});

/** Browser-safe current billing observation. A display never grants new-action eligibility. */
export const BillingViewSchema = z.strictObject({
  status: z.enum(['trial', 'active', 'inactive', 'unavailable']),
  observedAt: z.string().nullable(),
  trialEndsAt: z.string().nullable(),
  currentCycle: z.strictObject({ startTime: z.string(), endTime: z.string() }).nullable(),
  /** The store's own time zone, for every date here. Absent from an older server and when Shopify gave none. */
  timeZone: z.string().optional(),
  scheduledCancellation: z.boolean(),
  pendingChange: z.boolean(),
  newActionsAllowed: z.boolean(),
  plan: plan.nullable().optional(),
  pendingPlan: plan.nullable().optional(),
  productionTools: z.boolean().optional(),
  /** Collecting artwork after checkout; absent when the store has no monthly plans. */
  logoLater: z.boolean().optional(),
  /** Which customizable products the plans let customers buy (#1332). Absent when no plan has a limit and when Shopify
   * didn't answer; without a plan both are null. */
  includedProducts: z
    .strictObject({
      /** How many published products the store has. */
      published: z.number().int().nonnegative(),
      /** This staff member is the store owner, who may choose. */
      canChoose: z.boolean(),
      current: includedPlan.nullable(),
      next: includedPlan.extend({ startsAt: z.string() }).nullable(),
    })
    .optional(),
  standardPrice: z
    .strictObject({ amount: z.literal('49.99'), currency: z.literal('USD'), intervalDays: z.literal(30) })
    .nullable(),
  recurringPrice: z
    .strictObject({ amount: z.string(), currency: z.string(), billingPeriod: z.enum(['EVERY_30_DAYS', 'ANNUAL']) })
    .nullable(),
  developmentTerms: z.boolean(),
  managementUrl: z.string().nullable(),
});
export type BillingView = z.infer<typeof BillingViewSchema>;

/** One page of the window where the store owner chooses which products stay for sale. */
export type IncludedProductsPage = {
  products: { id: string; title: string; imageUrl: string | null; orders: number }[];
  /** The product number to continue after. */
  nextCursor: string | null;
  /** With the first page: every published product counted, the ones selected now, and the choice this was read from. */
  choice?: { total: number; selected: string[]; version: string };
};
