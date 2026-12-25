import type { createMerchantConfigService } from '../merchant-config.js';
import type { PublicationAuthority } from './publication-authority.ts';
import { prepareSigningForPublication } from './publication-signing.ts';
import { publicationStage } from './publication-timing.ts';
import type { createAutomaticSigningProvision } from './signing-automatic.js';
import type { SigningOwnerAction } from './signing-owner-action.js';
import type { StaffSessions } from './staff-session.ts';
import type { StoreFunctionSetup } from './store-function-setup.ts';

type PreparePublication = NonNullable<Parameters<typeof createMerchantConfigService>[0]['preparePublication']>;

/**
 * Makes a store ready for a publish: its checkout Functions, then a verified release, then its signing key.
 * Existing ready installations still use the ordinary M4 admission gates. A publish that has `started` has its key.
 */
export function createPublicationPreparation({
  storeFunctions,
  authority,
  sessions,
  signing,
  onStopped,
}: {
  storeFunctions: Pick<StoreFunctionSetup, 'check'>;
  authority: Pick<PublicationAuthority, 'verify'>;
  sessions: Pick<StaffSessions, 'active' | 'grant' | 'sessionToken' | 'timeZone'>;
  signing: {
    /** A private startup allocation allows initial setup of one store; no browser plan or status GET can
     * select or dispatch it. */
    owner: { tenantShopId: string; action: SigningOwnerAction } | null;
    /** Every other store gets its first, non-expiring key on its first publish. */
    automatic: ReturnType<typeof createAutomaticSigningProvision> | null;
  };
  /** Names the step that refused a publish, never a value. */
  onStopped(stage: string): void;
}): PreparePublication {
  return async (actor, started) => {
    // A store's first publish deploys its checkout Functions, which verification then observes.
    const functions = await publicationStage('functions-setup', () =>
      storeFunctions.check(actor, started ? 'repair' : 'publish'),
    );
    if (functions.status === 'preparing') {
      // Fail open until ready (spec §6.2): nothing is published or signed until both Functions block.
      onStopped('FUNCTIONS_PREPARING');
      return {
        ready: false,
        code: 'STORE_PREPARING' as const,
        readyAt: functions.readyAt,
        reason: `Your store is getting ready for customization. Publish again after ${functions.readyAt}.`,
      };
    }
    if (functions.status === 'interrupted') {
      // Every step re-reads the store, so publishing again continues where this one stopped.
      onStopped('FUNCTIONS_INTERRUPTED');
      return {
        ready: false,
        code: 'STORE_SETUP_INTERRUPTED' as const,
        reason: 'Setting up your store was interrupted and nothing was published. Publish again.',
      };
    }
    if (functions.status !== 'ready') {
      onStopped('FUNCTIONS_SETUP');
      return {
        ready: false,
        code: 'STORE_FUNCTIONS_UNAVAILABLE' as const,
        reason: "Insignia's checkout Functions need attention in Shopify.",
      };
    }
    if (!(await publicationStage('release-verification', () => authority.verify(actor)))) {
      onStopped('RELEASE_VERIFICATION');
      return { ready: false, reason: 'Publication verification is unavailable. Contact support.' };
    }
    if (started) return { ready: true, reason: null };
    // The owner's armed plan applies to its own store; every other store uses automatic provisioning.
    const owner = signing.owner?.tenantShopId === actor.tenantShopId ? signing.owner.action : null;
    const { automatic } = signing;
    if (!owner && !automatic) return { ready: true, reason: null };
    await sessions.active(actor);
    sessions.grant(actor);
    const token = sessions.sessionToken(actor);
    const timezone = sessions.timeZone(actor);
    const provision = !token
      ? null
      : owner
        ? ({ kind: 'owner', owner, token } as const)
        : automatic && timezone
          ? ({ kind: 'automatic', automatic, token, timezone } as const)
          : null;
    if (!provision) throw new Error('Publication authorization unavailable');
    // Provisioning re-uses the session token, which a publish may outlive (owner decision, 25 Nov 2026).
    const result = await publicationStage('signing', () => prepareSigningForPublication(actor, provision));
    await sessions.active(actor);
    return result;
  };
}
