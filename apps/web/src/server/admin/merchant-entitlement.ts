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
import { createMerchantBillingReader } from './billing.ts';
import type { AdminActor, AdminServices } from './contracts.ts';
import type { MerchantCatalog } from './merchant-catalog.ts';
import { type FeatureRules, goneProductsRead, publicationEligibility } from './publication-features.ts';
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

type IncludedProducts = NonNullable<AdminServices['includedProducts']>;
/** Products per page of the window, and how many pages of them one search request looks through. */
const PAGE = 50;
const SEARCH_BATCHES = 5;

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
  sessions: { active, grant, timeZone },
  catalog,
  commerce: configured,
  now,
}: {
  core: DurableCore;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'timeZone'>;
  catalog: Pick<MerchantCatalog, 'presence' | 'rows' | 'matching'>;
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
        products: {
          included: (actor, places, inForce) =>
            inForce
              ? core.includedProducts.read(shopScope(actor), places)
              : core.includedProducts.upcoming(shopScope(actor), places),
          endChoices: (actor, places, seenAt) => core.includedProducts.endChoices(shopScope(actor), places, seenAt),
          published: async (actor) =>
            (await core.includedProducts.published(actor.tenantShopId)).map(({ productId }) => productId),
        },
        timeZone,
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
    const gone = goneProductsRead((productNumbers) => catalog.presence(actor, productNumbers));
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
        gone,
      });
    };
  }
  /** One page of the published products, best sellers first, for the window where the store owner chooses. */
  const listIncluded: IncludedProducts['list'] = async (actor, { places, publishing, ids, query, cursor }) => {
    await active(actor);
    const all = await core.includedProducts.published(actor.tenantShopId);
    // The product that is being published isn't in the list yet, and is what the merchant came for.
    if (publishing && !all.some(({ productId }) => productId === publishing))
      all.unshift({ productId: publishing, orders: 0 });
    const choice = async () => {
      const { productIds, version } = await core.includedProducts.upcoming(shopScope(actor), places);
      const selected = all
        .map(({ productId }) => productId)
        .filter((id) => id === publishing || productIds.includes(id));
      return { total: all.length, selected, version };
    };
    const rest = ids
      ? all.filter(({ productId }) => ids.includes(productId))
      : all.slice(cursor ? all.findIndex(({ productId }) => productId === cursor) + 1 : 0);
    const batch = rest.slice(0, query ? PAGE * SEARCH_BATCHES : PAGE);
    const numbers = batch.map(({ productId }) => productId);
    const matching = query ? await catalog.matching(actor, numbers, query) : null;
    const found = batch.filter(({ productId }) => !matching || matching.has(productId));
    const page = found.slice(0, PAGE);
    const last = (found.length > PAGE ? page : batch).at(-1);
    const rows = await catalog.rows(
      actor,
      page.map(({ productId }) => productId),
    );
    const orders = new Map(page.map((product) => [product.productId, product.orders]));
    return {
      products: rows.map(({ id, title, image }) => {
        const number = id.split('/').at(-1) ?? '';
        return { id: number, title, imageUrl: image?.url ?? null, orders: orders.get(number) ?? 0 };
      }),
      nextCursor: last && last !== rest.at(-1) ? last.productId : null,
      ...(!cursor && !query && !ids && { choice: await choice() }),
    };
  };
  /** Stores the store owner's choice for a plan with this many places, now or from its start. */
  const chooseIncluded: IncludedProducts['choose'] = async (actor, { places, productIds, version }) => {
    if (!actor.isAccountOwner || !actor.canEdit || !billing) return 'denied';
    const view = await billing(actor);
    const { current, next } = view.includedProducts ?? {};
    if (!view.newActionsAllowed) return 'denied';
    // The plan changed since the window opened.
    if (current?.places !== places && next?.places !== places) return 'changed';
    return core.transactions.run(async (tx) => {
      const scope = await core.tenants.lockActiveAuthorizationScope(tx, shopScope(actor));
      if (
        !scope ||
        scope.shopDomain !== actor.shop ||
        `gid://shopify/Shop/${scope.shopifyShopId}` !== actor.shopId ||
        actor.expiresAtMs <= Date.now()
      )
        return 'denied';
      return core.includedProducts.choose(tx, shopScope(actor), places, productIds, version);
    });
  };
  return { billing, readEligibility, includedProducts: { list: listIncluded, choose: chooseIncluded } };
}
