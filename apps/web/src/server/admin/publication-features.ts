import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { Eligibility } from '../merchant-config.ts';
import { configStage } from './config-timing.ts';

export type FeatureRules = { base: string; required: string; logoLater: string; options: string; pricing: string };
export type PublicationFeatureDecision =
  { allowed: true } | { allowed: false; code: 'PLAN_FEATURE_REQUIRED' | 'LOGO_LATER_PLAN_REQUIRED'; reason: string };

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

export type IncludedReads = {
  included(places: number): Promise<{ productIds: readonly string[] }>;
  gone(productNumbers: readonly string[]): Promise<string[]>;
};

export const PLACES_TAKEN_REASON = 'Product limit reached. Upgrade your plan to publish more.';

/**
 * An included product Shopify says no longer exists holds no place. This answer reserves nothing:
 * the publish decides again under the authorization lock.
 */
export async function publicationEligibility(
  input: {
    entitlement: EntitlementProjection;
    rules: FeatureRules;
    draft: MerchantDraft;
    productId: string;
  } & IncludedReads,
): Promise<Eligibility> {
  const features = publicationFeatures(input.entitlement, input.rules, input.draft);
  if (!features.allowed) return features;
  const places = input.entitlement.includedProducts;
  if (places === null) return { allowed: true, reason: null };
  const allowed = { allowed: true, reason: null, places };
  const { productIds } = await input.included(places);
  if (productIds.length < places || productIds.some((id) => input.productId === `gid://shopify/Product/${id}`))
    return allowed;
  // A failed read is no proof of deletion, so the places stay held.
  const gone = await input.gone(productIds).catch(() => []);
  if (gone.length) return { ...allowed, goneProducts: gone };
  return { allowed: false, code: 'FREE_PRODUCT_TAKEN', reason: PLACES_TAKEN_REASON };
}

export function goneProductsRead(
  presence: (productNumbers: readonly string[]) => Promise<{ deleted: string[] }>,
): IncludedReads['gone'] {
  return (productNumbers) =>
    configStage('free-product-read', async () => {
      const gone: string[] = [];
      for (let start = 0; start < productNumbers.length && !gone.length; start += 100)
        gone.push(...(await presence(productNumbers.slice(start, start + 100))).deleted);
      return gone;
    });
}
