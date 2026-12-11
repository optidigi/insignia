import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';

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
