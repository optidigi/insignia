import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { CatalogProductIdentity } from '@insignia/shopify';
import type { Eligibility } from '../merchant-config.ts';
import { configStage } from './config-timing.ts';

export type FeatureRules = { base: string; required: string; logoLater: string; options: string; pricing: string };
export type PublicationFeatureDecision =
  { allowed: true } | { allowed: false; code: 'PLAN_FEATURE_REQUIRED' | 'LOGO_LATER_PLAN_REQUIRED'; reason: string };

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

/** Included products as Shopify has them: the ones it says don't exist, and the title when it was read. */
export type IncludedHolders = { gone: string[]; title: string | null };
/** The reads behind the decision of a plan with a limited number of products. */
export type IncludedReads = {
  /** The product numbers a plan with this many places includes (`core.includedProducts.read`). */
  included(places: number): Promise<{ productIds: readonly string[] }>;
  /** These products in this shop. Rejects when the read fails, which the decision treats as all still there. */
  holders(productNumbers: readonly string[]): Promise<IncludedHolders>;
};

/** Free's refusal of a second product: its own code, so the editor can offer to choose this product for Free. */
export const FREE_PRODUCT_TAKEN_REASON =
  'Free includes one live customizable product, and another product holds it. Choose this product for Free or upgrade.';

/**
 * The publish decision for one draft of one product. A plan with a number includes that many customizable products
 * (#1332): one that is included may be published, and another only while there is a free place. An included product
 * that Shopify says no longer exists holds no place (#945): the decision allows the publish and names it, and the
 * publish command takes its place under the authorization lock. The command decides again there: this answer holds no
 * place. For a plan of one product, a refusal names the product that has the place when its read gave a title.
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
  const { gone, title } = await input.holders(productIds).catch(() => ({ gone: [], title: null }));
  if (gone.length) return { ...allowed, goneProducts: gone };
  return {
    allowed: false,
    code: 'FREE_PRODUCT_TAKEN',
    reason: FREE_PRODUCT_TAKEN_REASON,
    ...(title ? { freeProductTitle: title } : {}),
  };
}

/** `holders` from Shopify, timed as its own editor-read span: one product with its title, more in reads of 100.
 * Only Shopify's answer of no such product makes one gone; a failed read rejects. */
export function includedHoldersRead(
  identity: (productId: string) => Promise<CatalogProductIdentity>,
  presence: (productNumbers: readonly string[]) => Promise<{ deleted: string[] }>,
): IncludedReads['holders'] {
  return (productNumbers) =>
    configStage('free-product-read', async () => {
      const [only] = productNumbers;
      if (only && productNumbers.length === 1) {
        const { product } = await identity(`gid://shopify/Product/${only}`);
        return product === null ? { gone: [only], title: null } : { gone: [], title: product.title?.trim() || null };
      }
      const gone: string[] = [];
      for (let start = 0; start < productNumbers.length && !gone.length; start += 100)
        gone.push(...(await presence(productNumbers.slice(start, start + 100))).deleted);
      return { gone, title: null };
    });
}
