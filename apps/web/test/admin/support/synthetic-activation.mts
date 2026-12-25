import type { StoreRelease } from '@insignia/application';
import type { DurableCore } from '@insignia/database';

// TEST ONLY: synthetic looks at a store, never a provider call.
export const SYNTHETIC_INSTALLATION_ID = 'gid://shopify/AppInstallation/123';
export const syntheticStoreRelease = (shopId: string, observedAt: Date): StoreRelease => ({
  shopId,
  installationGeneration: '1',
  observedAt: observedAt.toISOString(),
  transform: 'present',
  validation: 'present',
  installation: { id: SYNTHETIC_INSTALLATION_ID, missingScopes: [] },
});
export function createSyntheticActivation({
  core,
  appId,
  remote,
  shopId,
}: {
  core: DurableCore;
  appId: string;
  remote: Parameters<DurableCore['productionActivations']['create']>[0]['remote'];
  shopId: string;
}) {
  const now = () => new Date('2026-10-01T12:00:00.000Z');
  return core.productionActivations.create({
    appId,
    remote,
    readiness: { storeRelease: () => syntheticStoreRelease(shopId, now()), currentDay: () => 20727 },
    now,
    maxObservationAgeMs: 1000,
  });
}
