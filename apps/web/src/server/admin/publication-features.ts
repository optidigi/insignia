import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { CatalogProductIdentity } from '@insignia/shopify';
import type { Eligibility } from '../merchant-config.ts';
import { configStage } from './config-timing.ts';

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

/** The Free product as Shopify has it: null only on Shopify's authoritative answer of no such product. */
export type FreeProductHolder = { title: string | null } | null;
/** The reads behind the Free decision. */
export type FreeReads = {
  /** The product number chosen for Free, if any. */
  freeProduct(): Promise<string | null>;
  hasPublished(): Promise<boolean>;
  /** The chosen product in this shop. Rejects when the read fails, which the decision treats as still held. */
  freeProductHolder(productNumber: string): Promise<FreeProductHolder>;
};

/** Free's refusal of a second product: its own code, so the editor can offer to choose this product for Free. */
export const FREE_PRODUCT_TAKEN_REASON =
  'Free includes one live customizable product, and another product holds it. Choose this product for Free or upgrade.';

/**
 * The publish decision for one draft of one product. Free (`m5.one-product`) allows one live customizable
 * product: the one chosen for Free, or, before a choice, the first product published. A chosen product that
 * Shopify says no longer exists holds no slot (#945): the decision allows the publish and names that stale
 * choice, which the publish command replaces under the authorization lock. A refusal names the product that
 * holds the slot when its read gave a title.
 */
export async function publicationEligibility(
  input: {
    entitlement: EntitlementProjection;
    rules: FeatureRules;
    draft: MerchantDraft;
    productId: string;
  } & FreeReads,
): Promise<Eligibility> {
  const features = publicationFeatures(input.entitlement, input.rules, input.draft);
  if (!features.allowed) return features;
  if (!input.entitlement.features.includes('m5.one-product')) return { allowed: true, reason: null };
  const refused = (title: string | null): Eligibility => ({
    allowed: false,
    code: 'FREE_PRODUCT_TAKEN',
    reason: FREE_PRODUCT_TAKEN_REASON,
    ...(title ? { freeProductTitle: title } : {}),
  });
  const allowed = { allowed: true, reason: null, singleProduct: true };
  const selected = await input.freeProduct();
  if (selected === null) return (await input.hasPublished()) ? refused(null) : allowed;
  if (input.productId === `gid://shopify/Product/${selected}`) return allowed;
  // A failed read is no proof of deletion, so the slot stays held.
  const holder = await input.freeProductHolder(selected).catch(() => ({ title: null }));
  return holder ? refused(holder.title) : { ...allowed, staleFreeProduct: selected };
}

/**
 * The Free reads' database part, started now, before the plan is known, so it overlaps the subscription read instead
 * of following it: the chosen product, then, only without a choice, the publication read. The Shopify read of the
 * holding product stays lazy: it runs only when the decision reaches it, after the plan is confirmed Free, so a paid
 * store never spends a catalog call on it. A failed read is observed only by the decision that reaches it.
 */
export function freeReadsAhead(reads: FreeReads): FreeReads {
  const selected = reads.freeProduct();
  const published = selected.then((chosen) => (chosen === null ? reads.hasPublished() : null));
  for (const read of [selected, published]) read.catch(() => undefined);
  return {
    freeProduct: () => selected,
    hasPublished: async () => (await published) ?? reads.hasPublished(),
    freeProductHolder: reads.freeProductHolder,
  };
}

/**
 * One actor's publish decisions (`readEligibility`). With `ahead`, the Free reads' database part for that product
 * starts now (`freeReadsAhead`); only the first decision, for that product, uses it, so a later decision (a publish
 * command's) reads current state. Every decision is `publicationEligibility`'s.
 */
export function eligibilityDecisions(
  reads: FreeReads,
  ahead?: { productId: string },
): (input: Omit<Parameters<typeof publicationEligibility>[0], keyof FreeReads>) => Promise<Eligibility> {
  let early = ahead ? { productId: ahead.productId, reads: freeReadsAhead(reads) } : null;
  return (input) => {
    const first = early;
    early = null;
    return publicationEligibility({ ...input, ...(first?.productId === input.productId ? first.reads : reads) });
  };
}

/** `freeProductHolder` from the shop's product identity read (#945), timed as its own editor-read span. Only
 * Shopify's answer of no such product is null; a failed read rejects, which the decision treats as held.
 * A product whose setup is already marked as deleted in Shopify (`markedDeleted`, database-only) is answered
 * null without the identity read; a failed mark read rejects like a failed identity read. Both stay lazy. */
export function freeProductHolderRead(
  identity: (productId: string) => Promise<CatalogProductIdentity>,
  markedDeleted?: (productNumber: string) => Promise<boolean>,
): (productNumber: string) => Promise<FreeProductHolder> {
  return async (productNumber) => {
    if (markedDeleted && (await markedDeleted(productNumber))) return null;
    return configStage('free-product-read', async () => {
      const { product } = await identity(`gid://shopify/Product/${productNumber}`);
      return product === null ? null : { title: product.title?.trim() || null };
    });
  };
}
