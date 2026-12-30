import {
  INCLUDED_PRODUCTS,
  MAX_INCLUDED_PRODUCTS,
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
  /** Left out: no limit. */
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

/** `m5.one-product` means a limit of one. It stays on Free while an older server, which reads its absence
 * as "no limit", may run again. */
function planIncludedProducts(plan: PlanGrant): number | null {
  return plan.includedProducts ?? (plan.features.includes('m5.one-product') ? 1 : null);
}
type PlanGrant = Pick<PlanFeaturePolicy, 'features' | 'includedProducts'>;

/** The switchable features of a plan in `store_plans`, for where the deployed policy isn't configured. A test compares it
 * with that mapping. */
export const PLAN_FEATURES: Record<Exclude<UsagePlan, 'none'>, readonly string[]> = {
  free: [],
  standard: [],
  pro: ['m5.logo-later', 'm5.production-tools'],
};

/**
 * What a store on this plan may use at that moment: the store's exception first, then the feature's setting, then the
 * plan. Only a current, recognized subscription has a plan to ask this for.
 */
export function grantedAccess(
  plan: PlanGrant,
  { testStore, audiences, exceptions }: StoreSwitches,
  at: Date,
): { features: string[]; includedProducts: number | null } {
  const exception = (name: keyof StoreSwitches['exceptions']) => {
    const found = exceptions[name];
    return found && (found.endsAt === null || +at < Date.parse(found.endsAt)) ? found : null;
  };
  const inPlan = (feature: SwitchableFeature) =>
    // The policy has no name of its own for copying a setup.
    plan.features.includes(feature === 'm5.copy-setup' ? 'm5.production-tools' : feature);
  const given = (feature: SwitchableFeature) =>
    exception(feature)?.allowed ??
    (audiences[feature] === 'everyone' || (audiences[feature] === 'test_stores' && testStore) || inPlan(feature));
  const products = exception(INCLUDED_PRODUCTS);
  return {
    features: [
      ...plan.features.filter((feature) => !(SWITCHABLE_FEATURES as readonly string[]).includes(feature)),
      ...SWITCHABLE_FEATURES.filter(given),
    ],
    includedProducts: products ? products.places : planIncludedProducts(plan),
  };
}

export function validEntitlementPolicy(config: EntitlementPolicyConfig): boolean {
  if (
    !config ||
    !config.policyVersion ||
    !Number.isSafeInteger(config.maxAgeMs) ||
    config.maxAgeMs <= 0 ||
    config.maxAgeMs > 5 * 60 * 1000 ||
    !Array.isArray(config.plans)
  )
    return false;
  const handles = new Set<string>();
  const ids = new Set<string>();
  for (const plan of config.plans) {
    if (
      !plan ||
      !plan.planHandle ||
      !plan.policyId ||
      !Array.isArray(plan.features) ||
      plan.features.some((feature: string) => !feature)
    )
      return false;
    // A plan applies to every shop subscribed to its handle; the read is already bound to the shop.
    if (plan.billing !== 'recurring-only' || 'usageHandle' in plan || 'includedUsage' in plan || 'shopId' in plan)
      return false;
    if (
      plan.includedProducts !== undefined &&
      (!Number.isSafeInteger(plan.includedProducts) ||
        plan.includedProducts < 1 ||
        plan.includedProducts > MAX_INCLUDED_PRODUCTS ||
        (plan.features.includes('m5.one-product') && plan.includedProducts !== 1))
    )
      return false;
    if (plan.name !== undefined && (typeof plan.name !== 'string' || !/^\S.{0,59}$/.test(plan.name))) return false;
    if (
      plan.monthlyAmount !== undefined &&
      (typeof plan.monthlyAmount !== 'string' || !/^(?:0|[1-9][0-9]{0,5})\.[0-9]{2}$/.test(plan.monthlyAmount))
    )
      return false;
    if (handles.has(plan.planHandle) || ids.has(plan.policyId)) return false;
    handles.add(plan.planHandle);
    ids.add(plan.policyId);
  }
  return true;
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
