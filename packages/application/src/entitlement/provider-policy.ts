/** Application policy for an observed, versioned subscription projection. Provider prices are not policy. */
import { MAX_INCLUDED_PRODUCTS } from '@insignia/contracts';
import type { ProviderTenantScopePort } from '../shopify/provider-scope.js';
export type ProviderSubscriptionSnapshot = {
  schemaVersion: 'm4-active-subscription-v1';
  sourceApiVersion: '2026-07';
  appId: string;
  shopId: string;
  /** M3 tenant identity and generation bind this observation across reinstall. */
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

/** Bind a verified provider read to the authenticated M3 tenant/install before projection. */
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
  /** How many customizable products the plan includes (#1332). Left out: no limit. */
  includedProducts?: number;
  /** What Billing calls the plan, and its monthly price in USD, such as "49.99". */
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
  /** How many customizable products a recognized plan includes; null: no limit. It grants nothing by itself. */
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

/** The plan's number of customizable products; null: no limit. A policy from before `includedProducts` says one product
 * with `m5.one-product`. That feature stays on Free as long as an older server, which reads its absence as "no limit",
 * may run again. */
export function planIncludedProducts(plan: Pick<PlanFeaturePolicy, 'features' | 'includedProducts'>): number | null {
  return plan.includedProducts ?? (plan.features.includes('m5.one-product') ? 1 : null);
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
    // A plan applies to every shop subscribed to its handle; the read is already bound to the requesting shop.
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
/** Fail closed for stale, malformed or unrecognized current provider state. */
export function projectEntitlement(
  snapshot: ProviderSubscriptionSnapshot | null,
  config: EntitlementPolicyConfig,
  context: {
    appId: string;
    shopId: string;
    tenantShopId: string;
    installationGeneration: string;
    now: Date;
    /** #1305: a shopper check may accept an older answer than the policy's maxAgeMs; the paid period still counts. */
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
          // Partner API snapshots stay on 2026-07 while Admin requests use 2026-10 (spec §6.10).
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
    features: [...plan.features],
    includedProducts: planIncludedProducts(plan),
    includedUsage: null,
    observedUsageQuantity: null,
    billableUsageAllowed: false,
    qualifyingUsageDisposition: 'NOT_METERED',
  };
}
