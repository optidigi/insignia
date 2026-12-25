import type { SupportedCheckoutPurchasePort } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  type AdminCredentialSource,
  createShopifyCheckoutPurchaseAdmission,
  type QualifiedCheckoutOrigin,
  type RuntimeReleaseProfile,
} from '@insignia/shopify';

/** Never browser or env JSON. */
export type NativePurchaseQualification = Readonly<{
  origin: QualifiedCheckoutOrigin;
  appId: string;
  appClientId: string;
}>;

export const nativePurchaseQualification: NativePurchaseQualification | null = null;

/**
 * The values were observed on a rewrite-dev test order. It asserts no historical localization or
 * Function execution.
 */
export function resolveNativePurchaseQualification(input: {
  appId: string;
  appClientId: string;
  releaseProfile: Pick<RuntimeReleaseProfile, 'admitsPurchases'>;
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
  });
}

export function createProductionPurchaseAdmission(input: {
  core: Pick<DurableCore, 'tenants'>;
  credentials: AdminCredentialSource;
  qualification?: NativePurchaseQualification | null;
  clock?: () => Date;
  releaseProfile: Pick<RuntimeReleaseProfile, 'functions'>;
}): SupportedCheckoutPurchasePort | undefined {
  const qualification = input.qualification === undefined ? nativePurchaseQualification : input.qualification;
  if (!qualification) return undefined;
  const { appId, appClientId } = qualification;
  return createShopifyCheckoutPurchaseAdmission({
    appId,
    appClientId,
    origin: qualification.origin,
    tenants: input.core.tenants,
    credentials: input.credentials,
    clock: input.clock,
    functions: input.releaseProfile.functions,
  });
}
