import {
  type EntitlementPolicyConfig,
  type PlanFeaturePolicy,
  planIncludedProducts,
  projectEntitlement,
} from '@insignia/application';
import { createObservability } from '@insignia/observability';
import { type ActiveSubscriptionSnapshot, PartnerSubscriptionError } from '@insignia/shopify';
import type { BillingView } from '../../shared/billing-view.js';
import type { AdminActor } from './contracts.js';

/** Shopify's supported top-level billing route for this app's configured handle.
 * No provider credential or app/client identity belongs in this display adapter.
 */
function managementUrl(shop: string, appHandle: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return null;
  return `https://admin.shopify.com/store/${shop.slice(0, -'.myshopify.com'.length)}/charges/${appHandle}/pricing_plans`;
}

type BoundSubscription = ActiveSubscriptionSnapshot & { tenantShopId: string; installationGeneration: string };
const logger = createObservability().logger;
/** Standard's nominal monthly listing rate, in USD. */
const STANDARD_MONTHLY_AMOUNT = '49.99';
/** Names and prices for a plan policy that has none of its own. */
const monthlyPlans: ReadonlyMap<string, NonNullable<BillingView['plan']>> = new Map([
  ['insignia-free', { name: 'Insignia Free', monthlyAmount: '0.00' }],
  ['insignia-standard', { name: 'Insignia Standard', monthlyAmount: STANDARD_MONTHLY_AMOUNT }],
  ['insignia-pro', { name: 'Insignia Pro', monthlyAmount: '69.99' }],
]);
function displayPlan(plan: PlanFeaturePolicy | undefined): BillingView['plan'] {
  if (!plan) return null;
  const { name, monthlyAmount } = { ...monthlyPlans.get(plan.planHandle), ...plan };
  return name && monthlyAmount ? { name, monthlyAmount } : null;
}

type StoredIncluded = { productIds: readonly string[]; deletedIds: readonly string[] };

export function createMerchantBillingReader(ports: {
  appId: string;
  /** Shopify app handle of the running release profile (production and staging differ). */
  appHandle: string;
  policy: EntitlementPolicyConfig;
  now(): Date;
  /** Verify the current installation and staff grant before and after the provider read. */
  current(actor: AdminActor): Promise<void>;
  read(actor: AdminActor): Promise<BoundSubscription>;
  /** The products a plan with this many places includes, from stored facts only. For a plan that isn't in force yet
   * null when nothing is stored: the best sellers are chosen when it starts. */
  readIncluded?(actor: AdminActor, places: number, inForce: boolean): Promise<StoredIncluded | null>;
}): (actor: AdminActor) => Promise<BillingView> {
  return async (actor) => {
    await ports.current(actor);
    let snapshot: BoundSubscription | null = null;
    try {
      snapshot = await ports.read(actor);
    } catch (error) {
      if (!(error instanceof PartnerSubscriptionError)) throw error;
      logger.error('admin_request_failed', {
        adminFailure: {
          adminRoute: 'billing',
          httpMethod: 'GET',
          errorClass: error.name,
          errorCode: error.kind.toUpperCase(),
        },
      });
    }
    await ports.current(actor);
    const projection = projectEntitlement(snapshot, ports.policy, {
      appId: ports.appId,
      shopId: actor.shopId,
      tenantShopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      now: ports.now(),
    });
    const fresh = projection.freshness === 'fresh';
    const recognized = fresh && projection.recognizedPolicyId !== null;
    const billingPeriod = recognized ? snapshot?.billingPeriod : null;
    const item = recognized ? snapshot?.items[0] : null;
    const policyFor = (handle: string | undefined) => ports.policy.plans.find((entry) => entry.planHandle === handle);
    const plan = displayPlan(policyFor(item?.handle));
    const pending = fresh ? projection.pendingProviderUpdate : null;
    const pendingHandle =
      pending?.billingPeriod === 'EVERY_30_DAYS' && pending.itemHandles.length === 1
        ? pending.itemHandles[0]
        : undefined;
    const pendingPolicy = policyFor(pendingHandle);
    const pendingPlan = displayPlan(pendingPolicy);
    // The screens for choosing know one place only.
    const inForce = projection.includedProducts === 1;
    const single =
      ports.readIncluded && (inForce || (pendingPolicy && planIncludedProducts(pendingPolicy) === 1))
        ? { included: await ports.readIncluded(actor, 1, inForce) }
        : null;
    const deletedProduct = single?.included?.productIds.length === 0 ? single.included.deletedIds[0] : undefined;
    const freeProductId = single?.included?.productIds[0] ?? deletedProduct ?? null;
    const recurringPrice =
      item?.price.kind === 'flat' && billingPeriod
        ? { amount: item.price.amount, currency: item.price.currency, billingPeriod }
        : null;
    return {
      status: !fresh
        ? 'unavailable'
        : !projection.active
          ? 'inactive'
          : !recognized
            ? 'unavailable'
            : projection.trial
              ? 'trial'
              : 'active',
      observedAt: fresh ? (snapshot?.observedAt ?? null) : null,
      trialEndsAt: recognized && projection.trial ? (snapshot?.trialEndsAt ?? null) : null,
      currentCycle: recognized ? (snapshot?.currentBillingCycle ?? null) : null,
      scheduledCancellation: fresh && projection.scheduledCancellation,
      pendingChange: fresh && projection.pendingProviderUpdate !== null,
      newActionsAllowed: recognized && projection.qualifyingUsageDisposition === 'NOT_METERED',
      ...(plan && { plan }),
      ...(pendingPlan && { pendingPlan }),
      ...(ports.policy.plans.some((entry) => entry.planHandle === 'insignia-pro') && {
        productionTools: recognized && projection.features.includes('m5.production-tools'),
        // Unknown plans leave this out, so the editor never says a Pro store needs Pro.
        ...(recognized && { logoLater: projection.features.includes('m5.logo-later') }),
      }),
      ...(single && {
        freeProductId,
        ...(freeProductId !== null && { freeProductDeleted: deletedProduct !== undefined }),
      }),
      // The nominal Standard rate is known for the 30-day option.
      standardPrice:
        !snapshot || billingPeriod === 'ANNUAL' || (plan && plan.monthlyAmount !== STANDARD_MONTHLY_AMOUNT)
          ? null
          : { amount: STANDARD_MONTHLY_AMOUNT, currency: 'USD', intervalDays: 30 },
      recurringPrice,
      // Shopify charges development stores $0 for a recognized paid plan.
      developmentTerms:
        recognized &&
        plan?.monthlyAmount !== '0.00' &&
        recurringPrice?.currency === 'USD' &&
        /^0(?:\.0+)?$/.test(recurringPrice.amount),
      managementUrl: managementUrl(actor.shop, ports.appHandle),
    };
  };
}
