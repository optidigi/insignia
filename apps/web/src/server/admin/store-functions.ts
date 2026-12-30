import { CREDENTIAL_MARGIN_MS } from '@insignia/application';
import {
  type ExpectedFunctionOwnership,
  FUNCTION_BLOCKING_WAIT_MS,
  type PublicationAdminTransport,
  type PublicationTenant,
} from '@insignia/shopify';
import type { AdminActor } from './contracts.ts';
import { type AutomaticFunctionResult, ensureStoreFunctions } from './function-automatic.ts';
import { type AdminCredentials, storeTransport } from './store-transport.ts';

export type StoreFunctions =
  { status: 'ready' | 'unavailable' | 'interrupted' | 'staff-refused' } | { status: 'preparing'; readyAt: string };

type Grant = Readonly<{ shop: string; accessToken: string; expiresAtMs: number }>;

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
 * A draft write may run on a reused grant, so before creating Functions it re-authenticates. A
 * publish just did.
 */
export async function runStoreFunctions(input: {
  actor: AdminActor;
  mode: 'draft' | 'publish';
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  active(actor: AdminActor): Promise<void>;
  grant(actor: AdminActor): Grant;
  authenticateFresh(): Promise<AdminActor | null>;
  onCreating?(): void;
  transportFor?(credentials: AdminCredentials): PublicationAdminTransport;
  now?: () => number;
}): Promise<AutomaticFunctionResult> {
  const now = input.now ?? Date.now;
  let authority = input.actor;
  const credentials: AdminCredentials = {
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
    transport: (
      input.transportFor ?? ((staff) => storeTransport({ staff, owner: authority.isAccountOwner === true, shop: null }))
    )(credentials),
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

/** An unreadable state is left to verification, which reads it again. */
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
    case 'STAFF_REFUSED':
      return { status: 'staff-refused' };
    case 'OWNER_ACTION_REQUIRED':
      return { status: 'unavailable' };
  }
}

export const draftCheckSettled = (result: AutomaticFunctionResult): boolean =>
  !['STOPPED', 'STAFF_REFUSED', 'UNREAD'].includes(result.state);

/**
 * `createdAt` comes after creation starts and each write has a 30 s authority window, so this errs
 * later, never earlier.
 */
const PROVISIONAL_READY_MARGIN_MS = 5 * 60_000;

/**
 * What this process last learned, so Home and the editor need no Shopify read. A restart forgets
 * it.
 */
export function createStorePreparation(now: () => number = Date.now) {
  const until = new Map<string, { at: number; provisional: boolean }>();
  /** Stores that never read again must not stay in memory. */
  function prune() {
    const at = now();
    for (const [key, known] of until) if (at >= known.at) until.delete(key);
  }
  return {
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
        case 'STAFF_REFUSED':
          if (until.get(key)?.provisional) until.delete(key);
          return;
      }
    },
    clear(key: string) {
      until.delete(key);
    },
    size: () => until.size,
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

/** A check that throws leaves no provisional time behind. */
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
