import { CREDENTIAL_MARGIN_MS } from '@insignia/application';
import {
  createPublicationAdminHttpTransport,
  type ExpectedFunctionOwnership,
  FUNCTION_BLOCKING_WAIT_MS,
  type PublicationAdminTransport,
  type PublicationTenant,
} from '@insignia/shopify';
import type { AdminActor } from './contracts.ts';
import { type AutomaticFunctionResult, ensureStoreFunctions } from './function-automatic.ts';

/** `ready` when the store's cart transform and validation block (or verification decides); `preparing` until a
 * publish can turn blocking on (spec §6.2); `interrupted` when creating or promoting stopped part-way and the
 * next publish resumes from the store; `unavailable` when only the owner can resolve it. */
export type StoreFunctions =
  { status: 'ready' | 'unavailable' | 'interrupted' } | { status: 'preparing'; readyAt: string };

type Credentials = Parameters<typeof createPublicationAdminHttpTransport>[0]['credentials'];
type Grant = Readonly<{ shop: string; accessToken: string; expiresAtMs: number }>;

/** A fresh authentication confirms the original actor only as the same staff member, session, shop and
 * installation, still able to edit. */
function sameStaffAuthority(original: AdminActor, confirmed: AdminActor | null, now: number) {
  return (
    !!confirmed &&
    confirmed.canEdit &&
    confirmed.expiresAtMs > now &&
    confirmed.shop === original.shop &&
    confirmed.shopId === original.shopId &&
    confirmed.staffId === original.staffId &&
    confirmed.sessionId === original.sessionId &&
    confirmed.tenantShopId === original.tenantShopId &&
    confirmed.installationId === original.installationId &&
    confirmed.installationGeneration === original.installationGeneration
  );
}

/**
 * One check of a store's Functions with this staff member's online authority. A draft write may run on a
 * reused grant and installation observation, so before it creates a new store's Functions it confirms the
 * same staff member with a fresh authentication, as a publish does; every later write of the check then uses
 * that fresher authority. A publish has just had its own fresh exchange and confirms nothing further.
 */
export async function runStoreFunctions(input: {
  actor: AdminActor;
  mode: 'draft' | 'publish';
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  /** Throws unless the actor's installation is still the active one. */
  active(actor: AdminActor): Promise<void>;
  /** The actor's current online grant; throws when it is unusable. */
  grant(actor: AdminActor): Grant;
  /** A fresh online exchange and installation read for the actor's own request. */
  authenticateFresh(): Promise<AdminActor | null>;
  /** Creation is about to write: see `ensureStoreFunctions`. */
  onCreating?(): void;
  transportFor?(credentials: Credentials): PublicationAdminTransport;
  now?: () => number;
}): Promise<AutomaticFunctionResult> {
  const now = input.now ?? Date.now;
  let authority = input.actor;
  const credentials: Credentials = {
    async acquire(request) {
      if (
        request.shopId !== input.tenant.shopId ||
        request.installationGeneration !== input.tenant.installationGeneration
      )
        return { kind: 'inactive' as const };
      let online: Grant;
      try {
        await input.active(authority);
        online = input.grant(authority);
      } catch {
        return { kind: 'inactive' as const };
      }
      return {
        kind: 'usable' as const,
        shopDomain: online.shop,
        accessToken: online.accessToken,
        accessExpiresAt: new Date(online.expiresAtMs),
      };
    },
  };
  return ensureStoreFunctions({
    tenant: input.tenant,
    expected: input.expected,
    transport: (input.transportFor ?? ((source) => createPublicationAdminHttpTransport({ credentials: source })))(
      credentials,
    ),
    clock: () => new Date(now()),
    async verifyAuthority() {
      await input.active(authority);
      const current = input.grant(authority);
      return new Date(Math.min(now() + 25_000, current.expiresAtMs - CREDENTIAL_MARGIN_MS, authority.expiresAtMs));
    },
    mode: input.mode,
    ...(input.onCreating ? { onCreating: input.onCreating } : {}),
    ...(input.mode === 'draft'
      ? {
          async confirmCreation() {
            const confirmed = await input.authenticateFresh();
            if (!confirmed || !sameStaffAuthority(input.actor, confirmed, now())) return false;
            authority = confirmed;
            return true;
          },
        }
      : {}),
  });
}

/** What a publish does with a check's result. An unreadable state is left to verification, which reads with
 * the store's own token. A stop part-way is resumable by publishing again; owner action is not. */
export function storeFunctionsStatus(result: AutomaticFunctionResult): StoreFunctions {
  switch (result.state) {
    case 'CREATED':
    case 'WAITING':
      return { status: 'preparing', readyAt: result.readyAt };
    case 'PRESENT':
    case 'PROMOTED':
    case 'UNREAD':
    case 'DEFERRED':
      return { status: 'ready' };
    case 'STOPPED':
      return { status: 'interrupted' };
    case 'OWNER_ACTION_REQUIRED':
      return { status: 'unavailable' };
  }
}

/** Results after which a draft write need not check the store again in this process: its Functions exist,
 * or only the owner can change them. A stop or an unreadable store is checked again on the next write. */
export const draftCheckSettled = (result: AutomaticFunctionResult): boolean =>
  result.state !== 'STOPPED' && result.state !== 'UNREAD';

/** How much later than creation start + the wait a provisional time is: Shopify's `createdAt` comes after creation
 * starts, and creation's writes each run within a 30-second authority window, so this errs later, never earlier. */
const PROVISIONAL_READY_MARGIN_MS = 5 * 60_000;

/**
 * Until when a new store is preparing (spec §6.2), as this process last learned it from the Function checks
 * that Home, the editor, draft writes and publishes make, so Home and the editor can say so before a publish without
 * any Shopify read. When creation starts, a provisional time (start + wait + margin) stands in until creation
 * reads back Shopify's `createdAt`; a creation that stops or cannot be read leaves none behind. Otherwise a
 * check that learns nothing (unreadable, stopped) keeps what is known; blocking Functions, a fresh release
 * record or a store only the owner can fix show nothing. A restart forgets it until the next such view, draft write or
 * publish checks the store again. Keyed by shop and installation generation.
 */
export function createStorePreparation(now: () => number = Date.now) {
  const until = new Map<string, { at: number; provisional: boolean }>();
  /** Drops passed times, so stores that never read again do not stay in memory. */
  function prune() {
    const at = now();
    for (const [key, known] of until) if (at >= known.at) until.delete(key);
  }
  return {
    /** Creation is about to write for this store. */
    creating(key: string) {
      prune();
      until.set(key, { at: now() + FUNCTION_BLOCKING_WAIT_MS + PROVISIONAL_READY_MARGIN_MS, provisional: true });
    },
    record(key: string, result: AutomaticFunctionResult) {
      prune();
      switch (result.state) {
        case 'CREATED':
        case 'WAITING':
        case 'DEFERRED': {
          const at = Date.parse(result.readyAt ?? '');
          if (Number.isFinite(at)) until.set(key, { at, provisional: false });
          else if (result.state !== 'DEFERRED' || until.get(key)?.provisional) until.delete(key);
          return;
        }
        case 'PRESENT':
        case 'PROMOTED':
        case 'OWNER_ACTION_REQUIRED':
          until.delete(key);
          return;
        case 'UNREAD':
        case 'STOPPED':
          if (until.get(key)?.provisional) until.delete(key);
          return;
      }
    },
    clear(key: string) {
      until.delete(key);
    },
    /** Entries held, for tests of the memory bound. */
    size: () => until.size,
    /** The ISO time a publish can turn blocking on, or null once it has passed or nothing is known. */
    readyAt(key: string): string | null {
      const known = until.get(key);
      if (known === undefined) return null;
      if (now() >= known.at) {
        until.delete(key);
        return null;
      }
      return new Date(known.at).toISOString();
    },
  };
}

/** Runs one Functions check that may create, recording what it learns. A check that throws (creation included)
 * leaves no provisional time behind, as an unreadable one does, and the error still reaches the caller. */
export async function trackStorePreparation(
  preparation: ReturnType<typeof createStorePreparation>,
  key: string,
  run: (onCreating: () => void) => Promise<AutomaticFunctionResult>,
): Promise<AutomaticFunctionResult> {
  let result: AutomaticFunctionResult;
  try {
    result = await run(() => preparation.creating(key));
  } catch (error) {
    preparation.record(key, { state: 'UNREAD' });
    throw error;
  }
  preparation.record(key, result);
  return result;
}
