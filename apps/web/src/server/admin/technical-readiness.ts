import { localDay } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import type { AdminServices } from './contracts.js';
import type { createStoreObserver } from './publication-authority.ts';
import type { StaffSessions } from './staff-session.ts';

export function createTechnicalReadiness({
  core,
  appId,
  sessions,
  observe,
  commercialConfigured,
}: {
  core: DurableCore;
  appId: string | undefined;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'timeZone'>;
  observe: ReturnType<typeof createStoreObserver>;
  commercialConfigured: boolean;
}): NonNullable<AdminServices['inspectReadiness']> {
  const { active, grant, timeZone } = sessions;
  return async (actor) => {
    await active(actor);
    grant(actor);
    if (!appId || !/^[1-9][0-9]*$/.test(appId)) throw new Error('Readiness configuration unavailable');
    const scope = {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    };
    const store = actor.canEdit ? await observe(actor) : null;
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
      store,
      signingKeyPresent: keys.some(
        (key) =>
          ['pending', 'active'].includes(key.state) &&
          key.wrappingKeyId !== null &&
          key.firstDay <= merchantDay &&
          key.lastDay >= merchantDay,
      ),
      commercialConfigured,
    };
  };
}
