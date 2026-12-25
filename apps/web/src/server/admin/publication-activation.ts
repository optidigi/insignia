import { localDay } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import { createPublicationAdminAdapter } from '@insignia/shopify';
import type { AdminActor } from './contracts.js';
import { type PublicationAuthority, staffTransport } from './publication-authority.ts';
import { publicationCall, publicationStage } from './publication-timing.js';
import type { StaffSessions } from './staff-session.ts';

/**
 * Each actor's publication coordinator: it writes to the store with that actor's online grant, and only while
 * the publication authority holds. Every advance first has the store verified for that actor.
 */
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
    // #656 O4: each Shopify request of the field reads and writes is counted in the publish request's call
    // summary; a write's own readback inside `set` is a field read.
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
    // Before the coordinator takes its locks.
    const verified = async () => {
      if (!(await publicationStage('release-check', () => authority.verify(actor))))
        throw new Error('Publication verification unavailable');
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
