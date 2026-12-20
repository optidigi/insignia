import type { SupportedCheckoutPurchasePort } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  type AdminCredentialSource,
  createShopifyCheckoutPurchaseAdmission,
  type QualifiedCheckoutOrigin,
  type RuntimeReleaseProfile,
  type RuntimeReleaseProfileName,
  resolveRuntimeReleaseProfile,
} from '@insignia/shopify';

/** Server composition after representative native qualification; never browser/env JSON. */
export type NativePurchaseQualification = Readonly<{
  origin: QualifiedCheckoutOrigin;
  appId: string;
  appClientId: string;
  activeVersionRef: string;
}>;

/** No unscoped default; the production entrypoint supplies the observed origin explicitly. */
export const nativePurchaseQualification: NativePurchaseQualification | null = null;

/** Native qualification from the independently read rewrite-dev test order and altered-member
 * checkout rejection: the Online Store checkout channel and the first supported order time. It
 * applies to every store; each order still needs that store's active installation, independent
 * release evidence and current Function ownership. It asserts no historical localization or
 * Function execution. */
export function resolveNativePurchaseQualification(input: {
  appId: string;
  appClientId: string;
  releaseProfile: Pick<RuntimeReleaseProfile, 'activeVersionRef' | 'admitsPurchases'>;
}): NativePurchaseQualification | null {
  if (
    !input.releaseProfile.admitsPurchases ||
    !/^[1-9][0-9]{0,19}$/.test(input.appId) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(input.appClientId)
  )
    return null;
  return Object.freeze({
    origin: Object.freeze({
      creatorAppId: 'gid://shopify/App/580111',
      supportedFrom: '2026-10-14T20:03:04Z',
    }),
    appId: input.appId,
    appClientId: input.appClientId,
    activeVersionRef: input.releaseProfile.activeVersionRef,
  });
}

export function createProductionPurchaseAdmission(input: {
  core: Pick<DurableCore, 'tenants' | 'trustedReleaseRecords'>;
  credentials: AdminCredentialSource;
  qualification?: NativePurchaseQualification | null;
  clock?: () => Date;
  releaseProfile: RuntimeReleaseProfileName;
}): SupportedCheckoutPurchasePort | undefined {
  const releaseProfile = resolveRuntimeReleaseProfile(input.releaseProfile);
  const qualification = input.qualification === undefined ? nativePurchaseQualification : input.qualification;
  if (!qualification) return undefined;
  if (qualification.activeVersionRef !== releaseProfile.activeVersionRef) return undefined;
  const { appId, appClientId } = qualification;
  return createShopifyCheckoutPurchaseAdmission({
    appId,
    appClientId,
    origin: qualification.origin,
    tenants: input.core.tenants,
    credentials: input.credentials,
    clock: input.clock,
    release: {
      async read({ scope, now }) {
        const evidence = await input.core.trustedReleaseRecords.read({
          scope,
          expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
          now,
        });
        return evidence ? { expectedBuild: evidence.expectedBuild, attestation: evidence.record.attestation } : null;
      },
    },
  });
}
