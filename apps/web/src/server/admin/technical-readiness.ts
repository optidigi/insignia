import { localDay } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  createPublicationAdminHttpTransport,
  expectedFunctionOwnership,
} from '@insignia/shopify';
import type { AdminServices } from './contracts.js';
import type { PublicationAuthority } from './publication-authority.ts';
import type { StaffSessions } from './staff-session.ts';
import { LEGACY_TRANSFORM_QUERY_SHA256, LEGACY_VALIDATION_QUERY_SHA256 } from './store-function-setup.ts';

/** Read-only technical observations of one store for its staff; they authorize nothing. */
export function createTechnicalReadiness({
  core,
  app: { appId, appClientId },
  sessions: { active, grant, timeZone },
  storedRelease,
  commercialConfigured,
}: {
  core: DurableCore;
  app: { appId: string | undefined; appClientId: string };
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'timeZone'>;
  storedRelease: PublicationAuthority['stored'];
  commercialConfigured: boolean;
}): NonNullable<AdminServices['inspectReadiness']> {
  return async (actor) => {
    await active(actor);
    const online = grant(actor);
    if (!appId || !/^[1-9][0-9]*$/.test(appId)) throw new Error('Readiness configuration unavailable');
    const scope = {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      appClientId,
    };
    const tenant = { ...scope, appId, shopifyShopId: actor.shopId };
    const transport = createPublicationAdminHttpTransport({
      credentials: {
        acquire: async (input) => {
          if (input.shopId !== scope.shopId || input.installationGeneration !== scope.installationGeneration)
            return { kind: 'inactive' as const };
          await active(actor);
          return {
            kind: 'usable' as const,
            shopDomain: actor.shop,
            accessToken: online.accessToken,
            accessExpiresAt: new Date(online.expiresAtMs),
          };
        },
      },
    });
    const evidence = await storedRelease(actor);
    // Diagnostic only; not an Active-version/Wasm attestation or release
    // authority. With trusted evidence, its release record supplies the query
    // fingerprints (live Admin returns `inputQuery: null`, so they are then
    // not compared; the record itself is the gate). Without it, a legacy
    // observation applies: a null query reports missing/unknown, and the
    // reviewed fingerprints of this source matter only if Admin returns one.
    const functions = await createFunctionOwnershipReconciler({ transport }).read(
      tenant,
      evidence
        ? expectedFunctionOwnership(appClientId, evidence.expectedBuild)
        : {
            appKey: appClientId,
            transformInputQuerySha256: LEGACY_TRANSFORM_QUERY_SHA256,
            validationInputQuerySha256: LEGACY_VALIDATION_QUERY_SHA256,
          },
    );
    const publicConfig = await createPublicationAdminAdapter({ transport }).read({
      ...tenant,
      field: 'public_config',
    });
    const keysScope = await core.signingKeys.getActiveScope(scope.shopId, scope.installationGeneration);
    const keys = keysScope ? await core.signingKeys.list(keysScope) : [];
    const ianaTimezone = timeZone(actor);
    if (!ianaTimezone) throw new Error('Trusted merchant calendar unavailable');
    const now = new Date();
    const merchantDay = localDay(now, ianaTimezone).ordinal;
    await active(actor);
    return {
      version: 'm5-admin-technical-readiness-v1',
      observedAt: now.toISOString(),
      shop: actor.shop,
      shopId: actor.shopId,
      tenantShopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      externalInstallationId: actor.installationId,
      canRead: actor.canRead,
      canEdit: actor.canEdit,
      ianaTimezone,
      merchantDay,
      functions,
      trustedRelease: evidence
        ? {
            recordId: evidence.record.recordId,
            activeAppVersionRef: evidence.record.activeAppVersionRef,
            expectedBuild: evidence.expectedBuild,
          }
        : null,
      signingKeyPresent: keys.some(
        (key) =>
          ['pending', 'active'].includes(key.state) &&
          key.wrappingKeyId !== null &&
          key.firstDay <= merchantDay &&
          key.lastDay >= merchantDay,
      ),
      publicConfigPresent: publicConfig !== null,
      commercialConfigured,
    };
  };
}
