import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { Eligibility } from '../merchant-config.ts';

export type FeatureRules = { base: string; required: string; logoLater: string; options: string; pricing: string };
export type PublicationFeatureDecision =
  | { allowed: true }
  | { allowed: false; code: 'PLAN_FEATURE_REQUIRED' | 'LOGO_LATER_PLAN_REQUIRED'; reason: string };

/**
 * Whether the current subscription grants every feature the draft uses. When the plan is usable and only
 * artwork after checkout is missing, the refusal says so, because turning that setting off is enough.
 */
export function publicationFeatures(
  entitlement: EntitlementProjection,
  rules: FeatureRules,
  draft: Pick<MerchantDraft, 'mode' | 'productionOptions' | 'pricingRules'> & {
    placements: readonly Pick<MerchantDraft['placements'][number], 'logoLaterAllowed'>[];
  },
): PublicationFeatureDecision {
  const needed = [rules.base];
  if (draft.mode === 'required') needed.push(rules.required);
  if (draft.placements.some((item) => item.logoLaterAllowed)) needed.push(rules.logoLater);
  if (draft.productionOptions.length) needed.push(rules.options);
  if (draft.pricingRules.length) needed.push(rules.pricing);
  const usable =
    entitlement.freshness === 'fresh' &&
    entitlement.active &&
    entitlement.recognizedPolicyId !== null &&
    entitlement.qualifyingUsageDisposition === 'NOT_METERED';
  const missing = needed.filter((feature) => !entitlement.features.includes(feature));
  if (usable && !missing.length) return { allowed: true };
  if (usable && missing.length === 1 && missing[0] === rules.logoLater)
    return {
      allowed: false,
      code: 'LOGO_LATER_PLAN_REQUIRED',
      reason:
        'Orders without artwork need Insignia Pro. Turn off ‘Allow orders without artwork’ for this product, or upgrade, then publish again.',
    };
  return {
    allowed: false,
    code: 'PLAN_FEATURE_REQUIRED',
    reason: 'Current subscription does not grant every configured feature',
  };
}

/**
 * The publish decision for one draft of one product. Free (`m5.one-product`) allows one live customizable
 * product: the one chosen for Free, or, before a choice, the first product published.
 */
export async function publicationEligibility(input: {
  entitlement: EntitlementProjection;
  rules: FeatureRules;
  draft: MerchantDraft;
  productId: string;
  /** The product number chosen for Free, if any. */
  freeProduct(): Promise<string | null>;
  hasPublished(): Promise<boolean>;
}): Promise<Eligibility> {
  const features = publicationFeatures(input.entitlement, input.rules, input.draft);
  if (!features.allowed) return features;
  if (!input.entitlement.features.includes('m5.one-product')) return { allowed: true, reason: null };
  const selected = await input.freeProduct();
  if (selected !== null ? input.productId !== `gid://shopify/Product/${selected}` : await input.hasPublished())
    return {
      allowed: false,
      reason: 'Free supports one live customizable product. Choose this product for Free or upgrade.',
    };
  return { allowed: true, reason: null, singleProduct: true };
}
