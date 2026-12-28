import {
  bindProviderSubscription,
  type EntitlementPolicyConfig,
  type EntitlementProjection,
  projectEntitlement,
} from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import type { ActiveSubscriptionSnapshot } from '@insignia/shopify';
import { LAST_GOOD_ANSWER_MS, type SubscriptionTarget } from './subscription-cache.ts';

export type BuyerEntitlement = EntitlementProjection & {
  /** null: no limit, or no plan that says so. */
  includedProductIds: readonly string[] | null;
};

/**
 * What the shop may sell now, for the Designer and every price alike. Only the subscription may come from memory; the
 * switches and the included products are read each time, so both see a change at once.
 */
export async function readBuyerEntitlement(
  input: {
    core: DurableCore;
    entitlementPolicy: EntitlementPolicyConfig;
    readSubscription(target: SubscriptionTarget): Promise<ActiveSubscriptionSnapshot>;
    clock(): Date;
  },
  target: SubscriptionTarget,
): Promise<BuyerEntitlement> {
  const { core } = input;
  const [bound, switches] = await Promise.all([
    input.readSubscription(target).then((raw) => bindProviderSubscription(raw, target, core.tenants)),
    core.storeSwitches.read(target.tenantShopId),
  ]);
  const entitlement = projectEntitlement(bound, input.entitlementPolicy, {
    ...target,
    now: input.clock(),
    switches,
    maxAgeMs: LAST_GOOD_ANSWER_MS,
  });
  const places = entitlement.includedProducts;
  const scope = { shopId: target.tenantShopId, installationGeneration: target.installationGeneration };
  return {
    ...entitlement,
    includedProductIds: places === null ? null : (await core.includedProducts.read(scope, places)).productIds,
  };
}
