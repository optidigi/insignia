import {
  type EntitlementPolicyConfig,
  grantedAccess,
  type PlanFeaturePolicy,
  projectEntitlement,
} from '@insignia/application';
import type { StoreSwitches } from '@insignia/contracts';
import { createObservability } from '@insignia/observability';
import { type ActiveSubscriptionSnapshot, PartnerSubscriptionError } from '@insignia/shopify';
import type { BillingView } from '../../shared/billing-view.js';
import type { AdminActor } from './contracts.js';
import { tenantOf } from './request-context.ts';

/** No provider credential or app/client identity belongs in this display adapter. */
function managementUrl(shop: string, appHandle: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return null;
  return `https://admin.shopify.com/store/${shop.slice(0, -'.myshopify.com'.length)}/charges/${appHandle}/pricing_plans`;
}

type BoundSubscription = ActiveSubscriptionSnapshot & { tenantShopId: string; installationGeneration: string };
const logger = createObservability().logger;
/** The last moment a Date can hold: every exception with an end is over then. */
const LAST_DATE = new Date(8.64e15);
const STANDARD_MONTHLY_AMOUNT = '49.99';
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

export function createMerchantBillingReader(ports: {
  appId: string;
  appHandle: string;
  policy: EntitlementPolicyConfig;
  now(): Date;
  /** Checked before and after the provider read. */
  current(actor: AdminActor): Promise<void>;
  read(actor: AdminActor): Promise<BoundSubscription>;
  switches(actor: AdminActor): Promise<StoreSwitches>;
  products?: {
    included(
      actor: AdminActor,
      places: number,
      inForce: boolean,
    ): Promise<{ productIds: readonly string[]; freedIds: readonly string[]; chosen: boolean }>;
    /** When every product fits the plan seen, earlier choices are over. */
    endChoices(actor: AdminActor, places: number | null, seenAt: string): Promise<void>;
    published(actor: AdminActor): Promise<readonly string[]>;
  };
  timeZone?(actor: AdminActor): string | null;
}): (actor: AdminActor) => Promise<BillingView> {
  async function includedView(
    actor: AdminActor,
    plan: {
      noPlan: boolean;
      current: number | null;
      next: { places: number | null; startsAt: string };
      /** When this plan was seen, unless fewer or an unknown number of places may follow. */
      stays: string | null;
    },
  ): Promise<BillingView['includedProducts']> {
    const { products } = ports;
    if (!products) return undefined;
    if (!plan.noPlan && plan.current === null && plan.next.places === null) {
      if (plan.stays) await products.endChoices(actor, null, plan.stays);
      return undefined;
    }
    const published = await products.published(actor);
    const limited = async (places: number | null, inForce: boolean) => {
      if (places === null) return null;
      const { productIds, freedIds, chosen } = await products.included(actor, places, inForce);
      const outside = published.filter((id) => !productIds.includes(id)).length;
      return { places, productIds: [...productIds], outside, chosen, deleted: freedIds.length > 0 };
    };
    const current = await limited(plan.current, true);
    if (current?.outside === 0 && plan.stays) await products.endChoices(actor, current.places, plan.stays);
    const next = await limited(plan.next.places, false);
    return {
      published: published.length,
      canChoose: actor.isAccountOwner === true && actor.canEdit,
      current,
      next: next && { ...next, startsAt: plan.next.startsAt },
    };
  }
  return async (actor) => {
    await ports.current(actor);
    let snapshot: BoundSubscription | null = null;
    try {
      snapshot = await ports.read(actor);
    } catch (error) {
      if (!(error instanceof PartnerSubscriptionError)) throw error;
      // The page shows it, and the next visit asks again.
      logger[error.transient ? 'warn' : 'error']('admin_request_failed', {
        adminFailure: {
          adminRoute: 'billing',
          httpMethod: 'GET',
          errorClass: error.name,
          errorCode: error.kind.toUpperCase(),
          ...tenantOf(actor),
        },
      });
    }
    // After the subscription, so that `stays` below holds for both.
    const switches = await ports.switches(actor);
    await ports.current(actor);
    const projection = projectEntitlement(snapshot, ports.policy, {
      appId: ports.appId,
      shopId: actor.shopId,
      tenantShopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      now: ports.now(),
      switches,
    });
    const fresh = projection.freshness === 'fresh';
    const recognized = fresh && projection.recognizedPolicyId !== null;
    const billingPeriod = recognized ? snapshot?.billingPeriod : null;
    const item = recognized ? snapshot?.items[0] : null;
    const policyFor = (handle: string | undefined) => ports.policy.plans.find((entry) => entry.planHandle === handle);
    const currentPolicy = policyFor(item?.handle);
    const plan = displayPlan(currentPolicy);
    const pending = fresh ? projection.pendingProviderUpdate : null;
    const pendingHandle =
      pending?.billingPeriod === 'EVERY_30_DAYS' && pending.itemHandles.length === 1
        ? pending.itemHandles[0]
        : undefined;
    const pendingPlan = displayPlan(policyFor(pendingHandle));
    const nextPolicy = pending?.itemHandles.length === 1 ? policyFor(pending.itemHandles[0]) : undefined;
    const startsAt = projection.trial ? snapshot?.trialEndsAt : snapshot?.currentBillingCycle?.endTime;
    const places = projection.includedProducts;
    const lastingPolicy = pending ? nextPolicy : currentPolicy;
    const lasting = lastingPolicy && grantedAccess(lastingPolicy, switches, LAST_DATE).includedProducts;
    const fewerMayFollow = lasting === undefined || (lasting !== null && (places === null || lasting < places));
    const includedProducts = await includedView(actor, {
      noPlan: fresh && !projection.active,
      current: places,
      next:
        recognized && nextPolicy && startsAt
          ? { places: grantedAccess(nextPolicy, switches, new Date(startsAt)).includedProducts, startsAt }
          : { places: null, startsAt: '' },
      stays: recognized && !fewerMayFollow ? (snapshot?.observedAt ?? null) : null,
    });
    const timeZone = ports.timeZone?.(actor);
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
      ...(timeZone && { timeZone }),
      scheduledCancellation: fresh && projection.scheduledCancellation,
      pendingChange: fresh && projection.pendingProviderUpdate !== null,
      newActionsAllowed: recognized && projection.qualifyingUsageDisposition === 'NOT_METERED',
      ...(plan && { plan }),
      ...(pendingPlan && { pendingPlan }),
      ...(ports.policy.plans.some((entry) => entry.planHandle === 'insignia-pro') && {
        productionTools: recognized && projection.features.includes('m5.production-tools'),
        setupCopy: recognized && projection.features.includes('m5.copy-setup'),
        // Unknown plans leave this out, so the editor never says a Pro store needs Pro.
        ...(recognized && { logoLater: projection.features.includes('m5.logo-later') }),
      }),
      ...(includedProducts && { includedProducts }),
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
