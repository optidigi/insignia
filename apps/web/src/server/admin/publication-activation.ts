import type { ActivationReadinessPort } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  createPublicationAdminHttpTransport,
  expectedFunctionOwnership,
  type resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import type { AdminActor } from './contracts.js';
import type { PublicationAuthority } from './publication-authority.ts';
import { publicationCall, publicationStage } from './publication-timing.js';
import { createBoundProductionActivationReadiness } from './release-evidence.js';
import type { StaffSessions } from './staff-session.ts';

/**
 * Each actor's publication coordinator: it writes to the store with that actor's online grant, and only while
 * the publication authority holds. Every advance first has the release verified for that actor.
 */
export function createPublicationActivation({
  core,
  app: { appId, appClientId },
  releaseProfile,
  sessions: { active, grant, call, timeZone },
  authority,
  readiness: activationReadiness,
}: {
  core: DurableCore;
  app: { appId: string | undefined; appClientId: string };
  releaseProfile: ReturnType<typeof resolveRuntimeReleaseProfile>;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'call' | 'timeZone'>;
  authority: PublicationAuthority;
  /** Server-owned capability that replaces the readiness built from the trusted release record. */
  readiness: Omit<ActivationReadinessPort, 'observeProjection'> | undefined;
}) {
  const activations = new WeakMap<AdminActor, ReturnType<typeof core.productionActivations.create>>();
  return (actor: AdminActor) => {
    const cached = activations.get(actor);
    if (cached) return cached;
    if (!appId || !/^[1-9][0-9]*$/.test(appId) || !actor.canEdit)
      throw new Error('Publication configuration unavailable');
    const credentials = {
      async acquire(input: { shopId: string; installationGeneration: string }) {
        if (input.shopId !== actor.tenantShopId || input.installationGeneration !== actor.installationGeneration)
          return { kind: 'inactive' as const };
        try {
          await active(actor);
        } catch {
          return { kind: 'inactive' as const };
        }
        const online = grant(actor);
        return {
          kind: 'usable' as const,
          shopDomain: actor.shop,
          accessToken: online.accessToken,
          accessExpiresAt: new Date(online.expiresAtMs),
        };
      },
    };
    const { execute } = createPublicationAdminHttpTransport({ credentials });
    // #656 O4: each Shopify request of the field reads and writes is counted in the publish request's call
    // summary; a write's own readback inside `set` is a field read.
    const adapter = createPublicationAdminAdapter({
      transport: {
        execute: (request, beforeSend) =>
          call(actor, () =>
            publicationCall(request.operation === 'set' ? 'field-write' : 'field-read', () =>
              execute(request, beforeSend),
            ),
          ),
      },
    });
    const remote = {
      ...adapter,
      set: (target: Parameters<typeof adapter.set>[0]) => adapter.set(target, () => authority.mayWrite(actor)),
    };
    const functions = createFunctionOwnershipReconciler({
      transport: { execute: (request, beforeSend) => call(actor, () => execute(request, beforeSend)) },
    });
    const coordinator = core.productionActivations.create({
      appId,
      appClientId,
      remote,
      readiness:
        activationReadiness ??
        createBoundProductionActivationReadiness({
          releaseProfile: releaseProfile.name,
          scope: {
            shopId: actor.tenantShopId,
            installationGeneration: actor.installationGeneration,
            appClientId,
          },
          ianaTimezone: timeZone(actor),
          records: core.trustedReleaseRecords,
          observeFunctions: async (scope, expected) => {
            await active(actor);
            const observed = await functions.read(
              { ...scope, appId, shopifyShopId: actor.shopId },
              expectedFunctionOwnership(appClientId, expected),
            );
            await active(actor);
            return observed;
          },
        }),
      maxObservationAgeMs: 30_000,
      beforeWrite: () => authority.mayWrite(actor),
    });
    const verified = () => publicationStage('release-check', () => authority.verify(actor));
    const coordinated = {
      ...coordinator,
      publications: {
        ...coordinator.publications,
        async advance(shopId: string, configId: string, operationId: string) {
          if (!(await verified())) throw new Error('Publication verification unavailable');
          return coordinator.publications.advance(shopId, configId, operationId);
        },
      },
      async advance(identity: Parameters<typeof coordinator.advance>[0]) {
        // Independent collection completes before PgActivationStore takes locks.
        // The coordinator still consumes passive evidence and checks each write.
        if (!(await verified())) throw new Error('Publication verification unavailable');
        return coordinator.advance(identity);
      },
    };
    activations.set(actor, coordinated);
    return coordinated;
  };
}
