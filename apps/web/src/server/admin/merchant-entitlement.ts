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
import { eligibilityDecisions, type FeatureRules, freeProductHolderRead } from './publication-features.ts';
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

/** What a store's Shopify subscription lets it do: the plan it sees, what it may publish and its one Free product. */
export function createMerchantEntitlement({
  core,
  sessions: { active, grant },
  catalog,
  commerce: configured,
  now,
}: {
  core: DurableCore;
  sessions: Pick<StaffSessions, 'active' | 'grant'>;
  catalog: Pick<MerchantCatalog, 'identity'>;
  /** Null when the app has no plan policy or Partner access: nothing may publish and no plan is shown. */
  commerce: Commerce | null;
  now: () => Date;
}) {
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
        readFreeProduct: (actor) => core.preferences.readFreeProduct(actor.tenantShopId, actor.installationGeneration),
        readFreeProductDeleted: (actor, productNumber) =>
          core.configs.isShopifyDeleted(actor.tenantShopId, productNumber),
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
    ahead?: { productId: string },
  ): Promise<(draft: MerchantDraft, productId: string) => Promise<Eligibility>> {
    if (!configured) return async () => ({ allowed: false, reason: 'Publication policy is not configured' });
    await active(actor);
    // The editor's Free database reads overlap the subscription read below (`eligibilityDecisions`).
    const decide = eligibilityDecisions(
      {
        freeProduct: () => core.preferences.readFreeProduct(actor.tenantShopId, actor.installationGeneration),
        hasPublished: () => core.configs.hasPublished(actor.tenantShopId),
        // #945: a chosen product already marked deleted in Shopify answers without the identity read.
        freeProductHolder: freeProductHolderRead(
          (productId) => catalog.identity(actor, productId),
          (productNumber) => core.configs.isShopifyDeleted(actor.tenantShopId, productNumber),
        ),
      },
      ahead,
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
      return decide({ entitlement, rules: configured.policy.features, draft, productId });
    };
  }
  /** Chooses the one product a Free store may publish, if the choice is still the one the merchant saw. */
  const chooseFreeProduct: NonNullable<AdminServices['configs']['chooseFreeProduct']> = async (
    actor,
    productId,
    expectedProductId,
  ) => {
    if (!actor.isAccountOwner || !actor.canEdit || !billing) return 'denied';
    const view = await billing(actor);
    if (!view.newActionsAllowed || (view.plan?.name !== 'Insignia Free' && view.pendingPlan?.name !== 'Insignia Free'))
      return 'denied';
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
      const current = await core.preferences.readFreeProduct(actor.tenantShopId, actor.installationGeneration, tx);
      if (current === numeric) return 'selected';
      if (current !== expectedProductId) return 'conflict';
      await core.preferences.chooseFreeProduct(tx, actor.tenantShopId, actor.installationGeneration, numeric);
      return 'selected';
    });
  };
  return { billing, readEligibility, chooseFreeProduct };
}
