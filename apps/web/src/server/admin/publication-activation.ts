import type { ActivationReadinessPort } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import {
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  createPublicationAdminHttpTransport,
  createShopifyAvailabilityHoldV3Port,
  expectedFunctionOwnership,
  PublicationAdminError,
  type PublicationAdminTransport,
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
  sessions: { active, grant, repeatRefusedRead, timeZone },
  authority,
  readiness: activationReadiness,
}: {
  core: DurableCore;
  app: { appId: string | undefined; appClientId: string };
  releaseProfile: ReturnType<typeof resolveRuntimeReleaseProfile>;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'repeatRefusedRead' | 'timeZone'>;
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
    const transport = createPublicationAdminHttpTransport({ credentials });
    /** Repeats a field or Function read refused because another request replaced this staff session's token; a
     * field write (`set`) is always sent as it is, once. */
    const repeatingReads = ({ execute }: PublicationAdminTransport): PublicationAdminTransport => ({
      execute: (request, beforeSend) =>
        ['read_shop', 'read_product', 'function_ownership'].includes(request.operation)
          ? repeatRefusedRead(actor, async () => {
              const response = await execute(request, beforeSend);
              if (response.status === 401) throw new PublicationAdminError('unauthorized');
              return response;
            })
          : execute(request, beforeSend),
    });
    // #656 O4: each Shopify request of the field reads and writes is counted in the publish request's call
    // summary; a write's own readback inside `set` is a field read.
    const adapter = createPublicationAdminAdapter({
      transport: repeatingReads({
        execute: (request, beforeSend) =>
          publicationCall(request.operation === 'set' ? 'field-write' : 'field-read', () =>
            transport.execute(request, beforeSend),
          ),
      }),
    });
    const remote = {
      ...adapter,
      set(target: Parameters<typeof adapter.set>[0], beforeSend?: () => boolean) {
        return adapter.set(target, () => authority.mayWrite(actor) && (beforeSend?.() ?? true));
      },
    };
    const functions = createFunctionOwnershipReconciler({ transport: repeatingReads(transport) });
    const coordinator = core.productionActivations.create({
      appId,
      appClientId,
      remote,
      availability: createShopifyAvailabilityHoldV3Port({
        credentials,
        beforeWrite: () => authority.mayWrite(actor),
        isCurrent: async (scope) => {
          if (
            scope.shopId !== actor.tenantShopId ||
            scope.installationGeneration !== actor.installationGeneration ||
            scope.appClientId !== appClientId ||
            scope.shopifyShopId !== actor.shopId
          )
            return false;
          try {
            await active(actor);
            return true;
          } catch {
            return false;
          }
        },
        fetchImpl: globalThis.fetch.bind(globalThis),
        timeCall: publicationCall,
      }),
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
    async function settled(identity: Parameters<typeof coordinator.advance>[0]) {
      await active(actor);
      if (identity.shopId !== actor.tenantShopId) throw new Error('Publication scope mismatch');
      const candidate = await coordinator.read(identity);
      const publication = await core.configs.getCurrentPublication(identity.shopId, identity.configId);
      const config = await core.configs.getConfig(identity.shopId, identity.configId);
      return (
        candidate?.state.kind === 'RESTORED' &&
        candidate.evidence !== null &&
        publication?.operationId === identity.operationId &&
        publication.status === 'activated' &&
        publication.phase === 'active' &&
        config?.effectiveOperationId === identity.operationId
      );
    }
    /** A settled publication needs no release; otherwise its record is read (collected if stale). */
    const releaseChecked = (identity: Parameters<typeof coordinator.advance>[0]) =>
      publicationStage('release-check', async () => (await settled(identity)) || (await authority.verify(actor)));
    const coordinated = {
      ...coordinator,
      publications: {
        ...coordinator.publications,
        async advance(shopId: string, configId: string, operationId: string) {
          if (!(await releaseChecked({ shopId, configId, operationId })))
            throw new Error('Publication verification unavailable');
          return coordinator.publications.advance(shopId, configId, operationId);
        },
      },
      async advance(...[identity, options]: Parameters<typeof coordinator.advance>) {
        // Independent collection completes before PgActivationStore takes locks.
        // The coordinator still consumes passive evidence and checks each write.
        if (!(await releaseChecked(identity))) throw new Error('Publication verification unavailable');
        return coordinator.advance(identity, options);
      },
    };
    activations.set(actor, coordinated);
    return coordinated;
  };
}
