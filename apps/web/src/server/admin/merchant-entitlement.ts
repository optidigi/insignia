import {
  bindProviderSubscription,
  type EntitlementPolicyConfig,
  projectEntitlement,
  validEntitlementPolicy,
} from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import type { createActiveSubscriptionClient } from '@insignia/shopify';
import type { Eligibility } from '../merchant-config.js';
import { createMerchantBillingReader } from './billing.js';
import type { AdminActor, AdminServices } from './contracts.js';
import type { MerchantCatalog } from './merchant-catalog.ts';
import { type FeatureRules, includedHoldersRead, publicationEligibility } from './publication-features.ts';
import type { StaffSessions } from './staff-session.ts';

export function featurePolicy(
  env: NodeJS.ProcessEnv,
): { catalog: EntitlementPolicyConfig; features: FeatureRules } | null {
  if (!env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON || !env.INSIGNIA_M5_FEATURES_JSON) return null;
  const catalog = JSON.parse(env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON) as EntitlementPolicyConfig;
  const features = JSON.parse(env.INSIGNIA_M5_FEATURES_JSON) as FeatureRules;
  if (
    !catalog ||
    !validEntitlementPolicy(catalog) ||
    !features ||
    ['base', 'required', 'logoLater', 'options', 'pricing'].some(
      (key) => typeof features[key as keyof FeatureRules] !== 'string' || !features[key as keyof FeatureRules],
    )
  )
    throw new Error('Admin entitlement policy invalid');
  return { catalog, features };
}

type Commerce = {
  appId: string;
  appHandle: string;
  policy: { catalog: EntitlementPolicyConfig; features: FeatureRules };
  partner: ReturnType<typeof createActiveSubscriptionClient>;
};

/** What a store's Shopify subscription lets it do: the plan it sees, what it may publish and which products its plan
 * includes. */
export function createMerchantEntitlement({
  core,
  sessions: { active, grant },
  catalog,
  commerce: configured,
  now,
}: {
  core: DurableCore;
  sessions: Pick<StaffSessions, 'active' | 'grant'>;
  catalog: Pick<MerchantCatalog, 'identity' | 'presence'>;
  /** Null when the app has no plan policy or Partner access: nothing may publish and no plan is shown. */
  commerce: Commerce | null;
  now: () => Date;
}) {
  const shopScope = (actor: AdminActor) => ({
    shopId: actor.tenantShopId,
    installationGeneration: actor.installationGeneration,
  });
  async function subscription(actor: AdminActor, { partner, appId }: Commerce) {
    const raw = await partner.read({ appId, shopId: actor.shopId });
    const { tenantShopId, installationGeneration } = await bindProviderSubscription(
      raw,
      {
        appId,
        shopId: actor.shopId,
        tenantShopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
      },
      core.tenants,
    );
    return { ...raw, tenantShopId, installationGeneration };
  }
  const billing = configured
    ? createMerchantBillingReader({
        appId: configured.appId,
        appHandle: configured.appHandle,
        policy: configured.policy.catalog,
        now,
        readIncluded: (actor, places, inForce) =>
          inForce
            ? core.includedProducts.read(shopScope(actor), places)
            : core.includedProducts.stored(shopScope(actor), places),
        async current(actor) {
          await active(actor);
          grant(actor);
        },
        read: (actor) => subscription(actor, configured),
      })
    : undefined;
  /** The Partner subscription read for one actor, then a decision per draft (#713: the editor read starts
   * the subscription read alongside its other reads). */
  async function readEligibility(
    actor: AdminActor,
  ): Promise<(draft: MerchantDraft, productId: string) => Promise<Eligibility>> {
    if (!configured) return async () => ({ allowed: false, reason: 'Publication policy is not configured' });
    await active(actor);
    const holders = includedHoldersRead(
      (productId) => catalog.identity(actor, productId),
      (productNumbers) => catalog.presence(actor, productNumbers),
    );
    const bound = await subscription(actor, configured);
    return async (draft, productId) => {
      const entitlement = projectEntitlement(bound, configured.policy.catalog, {
        appId: configured.appId,
        shopId: actor.shopId,
        tenantShopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        now: now(),
      });
      return publicationEligibility({
        entitlement,
        rules: configured.policy.features,
        draft,
        productId,
        included: (places) => core.includedProducts.read(shopScope(actor), places),
        holders,
      });
    };
  }
  /** Chooses the one product of a plan that includes one, now or from its next period, if the choice is still the one
   * the merchant saw. */
  const chooseFreeProduct: NonNullable<AdminServices['configs']['chooseFreeProduct']> = async (
    actor,
    productId,
    expectedProductId,
  ) => {
    if (!actor.isAccountOwner || !actor.canEdit || !billing) return 'denied';
    const view = await billing(actor);
    if (!view.newActionsAllowed || view.freeProductId === undefined) return 'denied';
    const numeric = /^gid:\/\/shopify\/Product\/([1-9][0-9]{0,19})$/.exec(productId)?.[1];
    if (!numeric) return 'missing';
    return core.transactions.run(async (tx) => {
      const scope = await core.tenants.lockActiveAuthorizationScope(tx, {
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
      });
      if (
        !scope ||
        scope.shopDomain !== actor.shop ||
        `gid://shopify/Shop/${scope.shopifyShopId}` !== actor.shopId ||
        actor.expiresAtMs <= Date.now()
      )
        return 'denied';
      const config = await core.configs.getByProductForUpdate(tx, actor.tenantShopId, numeric);
      if (!config) return 'missing';
      const stored = await core.includedProducts.stored(shopScope(actor), 1, tx);
      const current = stored?.productIds[0] ?? stored?.deletedIds[0] ?? null;
      if (current !== numeric && current !== expectedProductId) return 'conflict';
      await core.includedProducts.choose(tx, shopScope(actor), 1, [numeric]);
      return 'selected';
    });
  };
  return { billing, readEligibility, chooseFreeProduct };
}
