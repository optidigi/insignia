import { localDay } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { createPublicationAdminAdapter } from '@insignia/shopify';
import type { AdminActor } from './contracts.js';
import { type PublicationAuthority, StoreNotVerifiedError, staffTransport } from './publication-authority.ts';
import { publicationCall, publicationStage } from './publication-timing.ts';
import type { StaffSessions } from './staff-session.ts';

export function createPublicationActivation({
  core,
  appId,
  sessions,
  authority,
}: {
  core: DurableCore;
  appId: string | undefined;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'call' | 'timeZone'>;
  authority: PublicationAuthority;
}) {
  const activations = new WeakMap<AdminActor, ReturnType<typeof core.productionActivations.create>>();
  return (actor: AdminActor) => {
    const cached = activations.get(actor);
    if (cached) return cached;
    if (!appId || !/^[1-9][0-9]*$/.test(appId) || !actor.canEdit)
      throw new Error('Publication configuration unavailable');
    const { execute } = staffTransport(sessions, actor);
    const adapter = createPublicationAdminAdapter({
      transport: {
        execute: (request, beforeSend) =>
          publicationCall(request.operation === 'set' ? 'field-write' : 'field-read', () =>
            execute(request, beforeSend),
          ),
      },
    });
    const mayWrite = () => authority.mayWrite(actor);
    const timeZone = sessions.timeZone(actor);
    const coordinator = core.productionActivations.create({
      appId,
      remote: { ...adapter, set: (target: Parameters<typeof adapter.set>[0]) => adapter.set(target, mayWrite) },
      readiness: {
        storeRelease: () => authority.observed(actor),
        currentDay(candidate, now) {
          if (
            !timeZone ||
            candidate.shopId !== actor.tenantShopId ||
            candidate.scope.installationGeneration !== actor.installationGeneration
          )
            throw new Error('Trusted merchant calendar unavailable');
          return localDay(now, timeZone).ordinal;
        },
      },
      maxObservationAgeMs: 30_000,
      beforeWrite: mayWrite,
    });
    const verified = async () => {
      if (!(await publicationStage('release-check', () => authority.verify(actor)))) throw new StoreNotVerifiedError();
    };
    const coordinated: typeof coordinator = {
      publications: {
        ...coordinator.publications,
        async advance(shopId, configId, operationId) {
          await verified();
          return coordinator.publications.advance(shopId, configId, operationId);
        },
      },
      async advance(identity) {
        await verified();
        return coordinator.advance(identity);
      },
    };
    activations.set(actor, coordinated);
    return coordinated;
  };
}
