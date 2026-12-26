import { assertStoreRelease, type StoreRelease } from '@insignia/application';
import {
  createFunctionOwnershipReconciler,
  createPublicationAdminHttpTransport,
  expectedReleaseFunctions,
  type FunctionBuild,
} from '@insignia/shopify';
import type { AdminActor } from './contracts.js';
import type { StaffSessions } from './staff-session.ts';

/**
 * A step starts only while the last store look stays valid this long. The largest advance is 13
 * serial Admin calls, 4.6 s at 350 ms a call.
 */
export const PUBLICATION_STEP_RELEASE_LEAD_MS = 7_000;

export class StoreNotVerifiedError extends Error {
  constructor() {
    super('Publication verification unavailable');
    this.name = 'StoreNotVerifiedError';
  }
}

export function staffTransport(
  { active, grant, call }: Pick<StaffSessions, 'active' | 'grant' | 'call'>,
  actor: AdminActor,
) {
  const { execute } = createPublicationAdminHttpTransport({
    credentials: {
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
    },
  });
  return {
    execute: ((request, beforeSend) => call(actor, () => execute(request, beforeSend))) satisfies typeof execute,
  };
}

export function createStoreObserver(input: {
  appId: string | undefined;
  appClientId: string;
  functions: FunctionBuild;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'call'>;
}) {
  return async (actor: AdminActor): Promise<StoreRelease> => {
    if (!input.appId) throw new Error('Publication configuration unavailable');
    return createFunctionOwnershipReconciler({ transport: staffTransport(input.sessions, actor) }).readRelease(
      {
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        shopifyShopId: actor.shopId,
        appId: input.appId,
      },
      expectedReleaseFunctions(input.appClientId, input.functions),
    );
  };
}

export function createPublicationAuthority({
  sessions: { active, grant },
  observe,
}: {
  sessions: Pick<StaffSessions, 'active' | 'grant'>;
  observe(actor: AdminActor): Promise<StoreRelease>;
}) {
  const observed = new WeakMap<AdminActor, StoreRelease>();
  const matches = (actor: AdminActor, aheadMs = 0) => {
    const release = observed.get(actor);
    if (!release) return false;
    try {
      assertStoreRelease(
        release,
        {
          shopId: actor.tenantShopId,
          installationGeneration: actor.installationGeneration,
          externalInstallationId: actor.installationId,
        },
        new Date(Date.now() + aheadMs),
      );
      return true;
    } catch {
      return false;
    }
  };
  return {
    async verify(actor: AdminActor): Promise<boolean> {
      await active(actor);
      grant(actor);
      if (matches(actor, PUBLICATION_STEP_RELEASE_LEAD_MS)) return true;
      observed.delete(actor);
      const release = await observe(actor).catch(() => null);
      await active(actor);
      if (release) observed.set(actor, release);
      return matches(actor, PUBLICATION_STEP_RELEASE_LEAD_MS);
    },
    mayWrite: (actor: AdminActor) => actor.expiresAtMs > Date.now() && matches(actor),
    observed: (actor: AdminActor) => observed.get(actor) ?? null,
  };
}
export type PublicationAuthority = ReturnType<typeof createPublicationAuthority>;
