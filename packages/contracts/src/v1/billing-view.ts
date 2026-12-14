import { z } from 'zod';

const plan = z.strictObject({
  name: z.enum(['Insignia Free', 'Insignia Standard', 'Insignia Pro']),
  monthlyAmount: z.enum(['0.00', '49.99', '69.99']),
});

/** Browser-safe current billing observation. A display never grants new-action eligibility. */
export const BillingViewSchema = z.strictObject({
  status: z.enum(['trial', 'active', 'inactive', 'unavailable']),
  observedAt: z.string().nullable(),
  trialEndsAt: z.string().nullable(),
  currentCycle: z.strictObject({ startTime: z.string(), endTime: z.string() }).nullable(),
  scheduledCancellation: z.boolean(),
  pendingChange: z.boolean(),
  newActionsAllowed: z.boolean(),
  plan: plan.nullable().optional(),
  pendingPlan: plan.nullable().optional(),
  productionTools: z.boolean().optional(),
  /** Collecting artwork after checkout; absent when the store has no monthly plans. */
  logoLater: z.boolean().optional(),
  freeProductId: z.string().nullable().optional(),
  /** The chosen Free product is marked deleted in Shopify (#945); a stored fact, not a live read. */
  freeProductDeleted: z.boolean().optional(),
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
