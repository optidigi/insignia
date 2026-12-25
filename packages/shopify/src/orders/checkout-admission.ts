import {
  assertFreshObservation,
  assertStoreRelease,
  CheckoutUnverifiedError,
  isStaffDraftOrder,
  type ProviderTenantScopePort,
  STORE_RELEASE_MAX_AGE_MS,
  type SupportedCheckoutPurchasePort,
} from '@insignia/application';
import type { AdminCredentialSource } from '../contextual-pricing.js';
import { createFunctionOwnershipReconciler, expectedReleaseFunctions } from '../function-ownership.js';
import { createPublicationAdminHttpTransport } from '../publication-admin.js';
import type { FunctionBuild } from '../runtime-release-profile.js';

/** Trusted native qualification, never derived from a source label or browser input. It names the
 * checkout channel and the first supported order time. Orders staff made from a draft are admitted
 * beside that channel, under the same checks. It applies to every store, whose own active
 * installation, scopes and Functions are checked per order below. */
export type QualifiedCheckoutOrigin = Readonly<{
  creatorAppId: string;
  supportedFrom: string;
}>;
export type CheckoutAdmissionConfig = {
  appId: string;
  appClientId: string;
  origin: QualifiedCheckoutOrigin | null;
  tenants: ProviderTenantScopePort;
  credentials: AdminCredentialSource;
  /** The running release's Function build. */
  functions: FunctionBuild;
  fetchImpl?: typeof fetch;
  clock?: () => Date;
};

export function createShopifyCheckoutPurchaseAdmission(config: CheckoutAdmissionConfig): SupportedCheckoutPurchasePort {
  if (!/^[1-9][0-9]{0,19}$/.test(config.appId) || !/^[A-Za-z0-9_-]{1,128}$/.test(config.appClientId))
    throw new TypeError('Checkout admission app identity unavailable');
  const origin = config.origin ? Object.freeze({ ...config.origin }) : null;
  const appId = config.appId,
    appClientId = config.appClientId;
  const clock = config.clock ?? (() => new Date());
  return {
    async admit({ order }) {
      const creatorAppId = order.checkoutOrigin?.creatorAppId;
      const observed = Date.parse(order.observedAt),
        created = Date.parse(order.createdAt);
      if (
        !origin ||
        !/^gid:\/\/shopify\/App\/[1-9][0-9]{0,19}$/.test(origin.creatorAppId) ||
        !creatorAppId ||
        !(
          (creatorAppId === origin.creatorAppId && order.checkoutOrigin?.sourceName === 'web') ||
          isStaffDraftOrder(order)
        ) ||
        !/^[a-f0-9]{64}$/.test(order.checkoutOrigin?.checkoutTokenDigest ?? '') ||
        !Number.isFinite(created) ||
        !Number.isFinite(observed) ||
        created > observed ||
        !Number.isFinite(Date.parse(origin.supportedFrom)) ||
        created < Date.parse(origin.supportedFrom)
      )
        return null;
      try {
        assertFreshObservation(observed, clock(), STORE_RELEASE_MAX_AGE_MS);
        const target = { shopId: order.shopId, installationGeneration: order.installationGeneration };
        const resolved = await config.tenants.getActiveProviderScope(target);
        if (!resolved) throw new Error('Checkout admission installation unavailable');
        const active = { ...resolved };
        const functions = createFunctionOwnershipReconciler({
          transport: createPublicationAdminHttpTransport({
            credentials: {
              acquire: async (requested) => {
                if (
                  requested.shopId !== target.shopId ||
                  requested.installationGeneration !== target.installationGeneration
                )
                  throw new Error('Checkout admission scope unavailable');
                const credential = await config.credentials.acquire(requested);
                if (credential.kind === 'usable' && credential.shopDomain !== active.shopDomain)
                  throw new Error('Checkout admission destination unavailable');
                return credential;
              },
            },
            fetchImpl: config.fetchImpl,
            now: clock,
          }),
          clock,
        });
        const store = await functions.readRelease(
          { ...target, appId, shopifyShopId: `gid://shopify/Shop/${active.shopifyShopId}` },
          expectedReleaseFunctions(appClientId, config.functions),
        );
        const current = await config.tenants.getActiveProviderScope(target);
        if (
          !current ||
          current.shopId !== active.shopId ||
          current.installationGeneration !== active.installationGeneration ||
          current.shopifyShopId !== active.shopifyShopId ||
          current.shopDomain !== active.shopDomain ||
          current.externalInstallationId !== active.externalInstallationId
        )
          throw new Error('Checkout admission installation changed');
        const finished = clock();
        assertFreshObservation(observed, finished, STORE_RELEASE_MAX_AGE_MS);
        assertStoreRelease(store, active, finished);
        return { creatorAppId, enforcementObservedAt: finished.toISOString() };
      } catch (error) {
        throw new CheckoutUnverifiedError({ cause: error });
      }
    },
  };
}
