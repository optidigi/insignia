import { createHash } from 'node:crypto';
import {
  INCLUDED_PRODUCTS,
  MAX_INCLUDED_PRODUCTS,
  PLAN_RULES,
  type StoreSwitches,
  SWITCHABLE_FEATURES,
  type SwitchableFeature,
  type UsagePlan,
} from '@insignia/contracts';
import type { ProviderTenantScopePort } from '../shopify/provider-scope.js';
export type ProviderSubscriptionSnapshot = {
  schemaVersion: 'm4-active-subscription-v1';
  sourceApiVersion: '2026-07';
  appId: string;
  shopId: string;
  tenantShopId: string;
  installationGeneration: string;
  observedAt: string;
  active: boolean;
  billingPeriod: 'ANNUAL' | 'EVERY_30_DAYS' | null;
  cancelAtEndOfCycle: boolean;
  trialEndsAt: string | null;
  currentBillingCycle: { startTime: string; endTime: string } | null;
  items: { handle: string; price: { kind: 'flat' | 'tiered'; active: boolean }; usage: { quantity: string } | null }[];
  pendingUpdate: { billingPeriod: 'ANNUAL' | 'EVERY_30_DAYS'; itemHandles: string[] } | null;
};
export type UnscopedProviderSubscriptionSnapshot = Omit<
  ProviderSubscriptionSnapshot,
  'tenantShopId' | 'installationGeneration'
>;

export async function bindProviderSubscription(
  snapshot: UnscopedProviderSubscriptionSnapshot,
  scope: { appId: string; shopId: string; tenantShopId: string; installationGeneration: string },
  tenants: ProviderTenantScopePort,
): Promise<ProviderSubscriptionSnapshot> {
  if (
    snapshot.appId !== scope.appId ||
    snapshot.shopId !== scope.shopId ||
    !scope.tenantShopId ||
    !/^[1-9][0-9]*$/.test(scope.installationGeneration)
  )
    throw new Error('Provider subscription identity mismatch');
  const verified = await tenants.getActiveProviderScope({
    shopId: scope.tenantShopId,
    installationGeneration: scope.installationGeneration,
  });
  if (
    !verified ||
    verified.shopId !== scope.tenantShopId ||
    verified.installationGeneration !== scope.installationGeneration ||
    `gid://shopify/Shop/${verified.shopifyShopId}` !== scope.shopId
  )
    throw new Error('Provider subscription tenant identity mismatch');
  return { ...snapshot, tenantShopId: scope.tenantShopId, installationGeneration: scope.installationGeneration };
}
export type PlanFeaturePolicy = {
  billing: 'recurring-only';
  planHandle: string;
  policyId: string;
  features: readonly string[];
  /** A plan without a limit says so with the feature `UNLIMITED_PRODUCTS` instead. */
  includedProducts?: number;
  /** The plan's name in Billing and its monthly price in USD, such as "49.99". */
  name?: string;
  monthlyAmount?: string;
};
export type EntitlementPolicyConfig = {
  policyVersion: string;
  maxAgeMs: number;
  plans: readonly PlanFeaturePolicy[];
};
export type EntitlementProjection = {
  policyVersion: string;
  active: boolean;
  recognizedPolicyId: string | null;
  trial: boolean;
  features: string[];
  /** null: no limit. It grants nothing by itself. */
  includedProducts: number | null;
  includedUsage: number | null;
  observedUsageQuantity: string | null;
  billableUsageAllowed: boolean;
  qualifyingUsageDisposition: 'NOT_METERED' | 'DENY';
  scheduledCancellation: boolean;
  pendingProviderUpdate: ProviderSubscriptionSnapshot['pendingUpdate'];
  freshness: 'fresh' | 'stale' | 'missing';
  observedAt: string | null;
  sourceApiVersion: string | null;
};

/** A feature, because rollback servers refuse a policy with a field or value that they don't know. */
const UNLIMITED_PRODUCTS = 'm5.unlimited-products';
type PlanGrant = Pick<PlanFeaturePolicy, 'features' | 'includedProducts'>;

/** The switchable features of a plan in `store_plans`, for where the deployed policy isn't configured. A test compares it
 * with that mapping. */
export const PLAN_FEATURES: Record<Exclude<UsagePlan, 'none'>, readonly string[]> = {
  free: [],
  standard: [],
  pro: [PLAN_RULES.logoLater, 'm5.production-tools'],
};

// The policy has no name of its own for copying a setup.
const includes = (features: readonly string[], feature: SwitchableFeature) =>
  features.includes(feature === 'm5.copy-setup' ? 'm5.production-tools' : feature);
/** Which plans have a feature, the smallest first. */
export const plansWith = (feature: SwitchableFeature) =>
  (['free', 'standard', 'pro'] as const).filter((plan) => includes(PLAN_FEATURES[plan], feature));

/** An exception counts until its end. */
export const exceptionEnded = ({ endsAt }: { endsAt: string | null }, at: Date) =>
  endsAt !== null && Date.parse(endsAt) <= +at;
/** A store's fixed place for one feature, from 0 to 99. A share has the places below it, so a larger share only adds
 * stores. Another calculation would take the feature from stores that have it. */
export const sharePlace = (feature: SwitchableFeature, shopId: string) =>
  createHash('sha256').update(`${feature}:${shopId}`).digest().readUInt32BE() % 100;

/** `given` and `taken`: by the store's own exception. `paused`: the store has it again once the feature is resumed.
 * `none`: nothing gives it. */
export type FeatureReason =
  'plan' | 'share' | 'test_stores' | 'everyone' | 'given' | 'taken' | 'paused' | 'plan-unknown' | 'none';
/** `allowed` null: it depends on a plan that we don't know. */
export type FeatureDecision = { allowed: boolean | null; reason: FeatureReason };
/** The last known plan, as `decideFeature` takes it. */
export const planGrant = (plan: UsagePlan | null) =>
  plan === null || plan === 'none' ? plan : { features: PLAN_FEATURES[plan] };
/** What gives a feature to a store whose plan doesn't have it. */
function audienceReason(
  { shopId, testStore, developmentStore, audiences }: StoreSwitches,
  feature: SwitchableFeature,
): FeatureReason {
  const audience = audiences[feature];
  const share = typeof audience === 'number' ? audience : null;
  if (audience === 'everyone') return 'everyone';
  if (testStore && (audience === 'test_stores' || share !== null)) return 'test_stores';
  if (share !== null && !developmentStore && sharePlace(feature, shopId) < share) return 'share';
  return 'none';
}
/**
 * Whether a store may use a feature at that moment, and why (specification §6.6). `none`: it has no current, recognized
 * subscription. Null: we don't know its plan.
 */
export function decideFeature(
  plan: Pick<PlanFeaturePolicy, 'features'> | 'none' | null,
  switches: StoreSwitches,
  feature: SwitchableFeature,
  at: Date,
): FeatureDecision {
  if (plan === 'none') return { allowed: false, reason: 'none' };
  const stored = switches.exceptions[feature];
  const exception = stored && !exceptionEnded(stored, at) ? stored : null;
  if (exception && !exception.allowed) return { allowed: false, reason: 'taken' };
  if (!plan) return { allowed: null, reason: 'plan-unknown' };
  const inPlan = includes(plan.features, feature);
  const paused = switches.paused.includes(feature);
  if (inPlan && (paused || !exception)) return { allowed: true, reason: 'plan' };
  const reason = exception ? 'given' : audienceReason(switches, feature);
  if (reason === 'none') return { allowed: false, reason };
  return paused ? { allowed: false, reason: 'paused' } : { allowed: true, reason };
}

/** What a store on this plan may use at that moment. Only a current, recognized subscription has a plan to ask this for. */
export function grantedAccess(
  plan: PlanGrant,
  switches: StoreSwitches,
  at: Date,
): { features: string[]; includedProducts: number | null } {
  const products = switches.exceptions[INCLUDED_PRODUCTS];
  return {
    features: [
      ...plan.features.filter((feature) => !(SWITCHABLE_FEATURES as readonly string[]).includes(feature)),
      ...SWITCHABLE_FEATURES.filter((feature) => decideFeature(plan, switches, feature, at).allowed),
    ],
    includedProducts: products && !exceptionEnded(products, at) ? products.places : (plan.includedProducts ?? null),
  };
}

const named = (value: unknown) => typeof value === 'string' && /^[^\p{Cc}]{1,128}$/u.test(value);
function exact(value: unknown, required: readonly string[], optional: readonly string[] = []) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}
/** A plan applies to every shop subscribed to its handle; the read is already bound to the shop. */
function validPlan(plan: PlanFeaturePolicy): boolean {
  const { includedProducts, name, monthlyAmount } = plan;
  return (
    plan.billing === 'recurring-only' &&
    named(plan.planHandle) &&
    named(plan.policyId) &&
    Array.isArray(plan.features) &&
    plan.features.length <= 32 &&
    plan.features.every(named) &&
    (plan.features.includes(UNLIMITED_PRODUCTS)
      ? includedProducts === undefined
      : Number.isSafeInteger(includedProducts) &&
        Number(includedProducts) >= 1 &&
        Number(includedProducts) <= MAX_INCLUDED_PRODUCTS) &&
    (name === undefined || (typeof name === 'string' && /^\S.{0,59}$/.test(name))) &&
    (monthlyAmount === undefined ||
      (typeof monthlyAmount === 'string' && /^(?:0|[1-9][0-9]{0,5})\.[0-9]{2}$/.test(monthlyAmount)))
  );
}
function validEntitlementPolicy(config: EntitlementPolicyConfig): boolean {
  return (
    exact(config, ['policyVersion', 'maxAgeMs', 'plans']) &&
    named(config.policyVersion) &&
    Number.isSafeInteger(config.maxAgeMs) &&
    config.maxAgeMs > 0 &&
    config.maxAgeMs <= 5 * 60 * 1000 &&
    Array.isArray(config.plans) &&
    config.plans.length >= 1 &&
    config.plans.length <= 8 &&
    config.plans.every(
      (plan) =>
        exact(plan, ['billing', 'planHandle', 'policyId', 'features'], ['includedProducts', 'name', 'monthlyAmount']) &&
        validPlan(plan),
    ) &&
    new Set(config.plans.map(({ planHandle }) => planHandle)).size === config.plans.length &&
    new Set(config.plans.map(({ policyId }) => policyId)).size === config.plans.length
  );
}
/** `INSIGNIA_M5_ENTITLEMENT_POLICY_JSON`, the same for the admin and the buyer. */
export function parseEntitlementPolicy(text: string): EntitlementPolicyConfig {
  const config = text.length <= 16384 ? (JSON.parse(text) as EntitlementPolicyConfig) : null;
  if (!config || !validEntitlementPolicy(config)) throw new Error('Invalid entitlement policy configuration');
  return config;
}
export function projectEntitlement(
  snapshot: ProviderSubscriptionSnapshot | null,
  config: EntitlementPolicyConfig,
  context: {
    appId: string;
    shopId: string;
    tenantShopId: string;
    installationGeneration: string;
    now: Date;
    switches: StoreSwitches;
    /** A shopper check may accept an answer older than maxAgeMs; the paid period still counts. */
    maxAgeMs?: number;
  },
): EntitlementProjection {
  if (!validEntitlementPolicy(config)) throw new Error('Invalid entitlement policy configuration');
  if (
    !context.tenantShopId ||
    !/^[1-9][0-9]*$/.test(context.installationGeneration) ||
    !Number.isFinite(context.now.getTime())
  )
    throw new Error('Invalid entitlement tenant context');
  const { now } = context;
  const observedMs = snapshot ? Date.parse(snapshot.observedAt) : NaN;
  const age = now.getTime() - observedMs;
  const freshness: EntitlementProjection['freshness'] =
    snapshot === null
      ? 'missing'
      : Number.isFinite(age) &&
          age >= 0 &&
          age <= (context.maxAgeMs ?? config.maxAgeMs) &&
          snapshot.schemaVersion === 'm4-active-subscription-v1' &&
          // Partner API snapshots stay on 2026-07 while Admin requests use 2026-10.
          snapshot.sourceApiVersion === '2026-07' &&
          snapshot.appId === context.appId &&
          snapshot.shopId === context.shopId &&
          snapshot.tenantShopId === context.tenantShopId &&
          snapshot.installationGeneration === context.installationGeneration
        ? 'fresh'
        : 'stale';
  const active = snapshot?.active === true;
  const base: EntitlementProjection = {
    policyVersion: config.policyVersion,
    active,
    recognizedPolicyId: null,
    trial: false,
    features: [],
    includedProducts: null,
    includedUsage: null,
    observedUsageQuantity: null,
    billableUsageAllowed: false,
    qualifyingUsageDisposition: 'DENY',
    scheduledCancellation: active && snapshot?.cancelAtEndOfCycle === true,
    pendingProviderUpdate: active ? (snapshot?.pendingUpdate ?? null) : null,
    freshness,
    observedAt: snapshot?.observedAt ?? null,
    sourceApiVersion: snapshot?.sourceApiVersion ?? null,
  };
  if (!active || freshness !== 'fresh' || !snapshot || !Array.isArray(snapshot.items)) return base;
  if (
    snapshot.items.some(
      (item) => !item || typeof item.handle !== 'string' || !item.price || typeof item.price.active !== 'boolean',
    )
  )
    return base;
  const handles = snapshot.items.map((item) => item.handle);
  if (new Set(handles).size !== handles.length) return base;
  const matched = config.plans.filter((plan) =>
    snapshot.items.some((item) => item.handle === plan.planHandle && item.price.kind === 'flat'),
  );
  if (matched.length !== 1) return base;
  const plan = matched[0];
  if (!plan) return base;
  if (
    (snapshot.billingPeriod !== 'EVERY_30_DAYS' && snapshot.billingPeriod !== 'ANNUAL') ||
    snapshot.items.length !== 1 ||
    snapshot.items[0]?.handle !== plan.planHandle ||
    snapshot.items[0]?.usage !== null
  )
    return base;
  const trial =
    snapshot.trialEndsAt !== null &&
    snapshot.currentBillingCycle === null &&
    Date.parse(snapshot.trialEndsAt) > now.getTime();
  const currentCycle =
    snapshot.currentBillingCycle !== null &&
    (snapshot.trialEndsAt === null ||
      (Date.parse(snapshot.trialEndsAt) <= Date.parse(snapshot.currentBillingCycle.startTime) &&
        Date.parse(snapshot.currentBillingCycle.startTime) <= observedMs)) &&
    Date.parse(snapshot.currentBillingCycle.startTime) <= now.getTime() &&
    Date.parse(snapshot.currentBillingCycle.endTime) > now.getTime();
  // A current subscription cycle grants configured recurring features, never
  // proof of invoice payment or permission to emit usage charges.
  if (!trial && !currentCycle) return base;
  return {
    ...base,
    recognizedPolicyId: plan.policyId,
    trial,
    ...grantedAccess(plan, context.switches, now),
    includedUsage: null,
    observedUsageQuantity: null,
    billableUsageAllowed: false,
    qualifyingUsageDisposition: 'NOT_METERED',
  };
}
