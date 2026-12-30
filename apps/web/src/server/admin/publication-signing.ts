import { PUBLICATION_STEP_MARGIN_MS, STORE_SETUP_REFUSED } from '../merchant-config.ts';
import type { AdminActor } from './contracts.js';
import type { AutomaticSigningState } from './signing-automatic.ts';
import type { SigningOwnerAction, SigningOwnerStatus } from './signing-owner-action.ts';

export type SigningPreparation = {
  ready: boolean;
  reason: string | null;
  resend?: true;
  code?: 'STORE_SETUP_PERMISSION_REQUIRED';
};

const READY: SigningPreparation = { ready: true, reason: null };
const UNAVAILABLE: SigningPreparation = {
  ready: false,
  reason: 'Publication preparation is unavailable. Contact support.',
};
const NEW_SESSION: SigningPreparation = { ready: false, reason: 'Publication needs a new session.', resend: true };

/**
 * Signing provisioning verifies and exchanges the session token itself, so it needs the token's
 * own step margin.
 */
function sessionTokenUsable(actor: AdminActor, now = Date.now()): boolean {
  return (actor.sessionTokenExpiresAtMs ?? actor.expiresAtMs) - now >= PUBLICATION_STEP_MARGIN_MS;
}

const OWNER_STATES_A_TOKEN_CAN_ADVANCE: readonly SigningOwnerStatus['state'][] = ['READY', 'PENDING'];

/** `resend`: a usable session token could still provision the key, and nothing was dispatched. */
export async function prepareSigningForPublication(
  actor: AdminActor,
  signing:
    | {
        kind: 'automatic';
        automatic: {
          ensure(actor: AdminActor, idToken: string | null, ianaTimezone: string): Promise<AutomaticSigningState>;
        };
        token: string;
        timezone: string;
      }
    | { kind: 'owner'; owner: Pick<SigningOwnerAction, 'prepare' | 'status'>; token: string },
  now = Date.now(),
): Promise<SigningPreparation> {
  const usable = sessionTokenUsable(actor, now);
  if (signing.kind === 'automatic') {
    const state = await signing.automatic.ensure(actor, usable ? signing.token : null, signing.timezone);
    if (state === 'SESSION_REQUIRED') return NEW_SESSION;
    if (state === 'STAFF_REFUSED') return { ready: false, ...STORE_SETUP_REFUSED };
    return state === 'READY' || state === 'PROVISIONED' ? READY : UNAVAILABLE;
  }
  if (!usable) {
    const current = await signing.owner.status(actor);
    if (current.state === 'PROVISIONED') return READY;
    return OWNER_STATES_A_TOKEN_CAN_ADVANCE.includes(current.state) ? NEW_SESSION : UNAVAILABLE;
  }
  const result = await signing.owner.prepare(actor, signing.token);
  return result.state === 'PROVISIONED' ? READY : UNAVAILABLE;
}
