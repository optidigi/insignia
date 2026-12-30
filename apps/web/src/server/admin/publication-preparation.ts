import { type createMerchantConfigService, STORE_SETUP_REFUSED } from '../merchant-config.ts';
import type { PublicationAuthority } from './publication-authority.ts';
import { prepareSigningForPublication } from './publication-signing.ts';
import { publicationStage } from './publication-timing.ts';
import type { createAutomaticSigningProvision } from './signing-automatic.js';
import type { SigningOwnerAction } from './signing-owner-action.js';
import type { StaffSessions } from './staff-session.ts';
import type { StoreFunctionSetup } from './store-function-setup.ts';

type PreparePublication = NonNullable<Parameters<typeof createMerchantConfigService>[0]['preparePublication']>;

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
    owner: { tenantShopId: string; action: SigningOwnerAction } | null;
    automatic: ReturnType<typeof createAutomaticSigningProvision> | null;
  };
  onStopped(stage: string): void;
}): PreparePublication {
  return async (actor) => {
    const functions = await publicationStage('functions-setup', () => storeFunctions.check(actor, 'publish'));
    if (functions.status === 'preparing') {
      // Fail open until ready (spec §6.2): nothing is published or signed until both Functions
      // block.
      onStopped('FUNCTIONS_PREPARING');
      return {
        ready: false,
        code: 'STORE_PREPARING' as const,
        readyAt: functions.readyAt,
        reason: `Your store is getting ready for customization. Publish again after ${functions.readyAt}.`,
      };
    }
    if (functions.status === 'interrupted') {
      onStopped('FUNCTIONS_INTERRUPTED');
      return {
        ready: false,
        code: 'STORE_SETUP_INTERRUPTED' as const,
        reason: 'Setting up your store was interrupted and nothing was published. Publish again.',
      };
    }
    if (functions.status === 'staff-refused') {
      onStopped('FUNCTIONS_STAFF_REFUSED');
      return { ready: false, ...STORE_SETUP_REFUSED };
    }
    if (functions.status !== 'ready') {
      onStopped('FUNCTIONS_SETUP');
      return { ready: false, reason: 'Publication setup is unavailable. Contact support.' };
    }
    if (!(await publicationStage('release-verification', () => authority.verify(actor)))) {
      onStopped('RELEASE_VERIFICATION');
      return { ready: false, reason: 'Publication verification is unavailable. Contact support.' };
    }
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
    // Provisioning re-uses the session token, which a publish may outlive.
    const result = await publicationStage('signing', () => prepareSigningForPublication(actor, provision));
    await sessions.active(actor);
    return result;
  };
}
