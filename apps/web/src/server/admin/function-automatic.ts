import {
  createFunctionOwnershipReconciler,
  type ExpectedFunctionOwnership,
  FUNCTION_BLOCKING_WAIT_MS,
  type FunctionSetupJournal,
  type PublicationAdminTransport,
  type PublicationTenant,
  promoteOwnedFunctionBlocking,
  provisionOwnedFunctions,
} from '@insignia/shopify';

export type AutomaticFunctionResult =
  /** Both deployments block: the store can publish. `PROMOTED`: this call turned blocking on. */
  | { state: 'PRESENT' | 'PROMOTED' }
  /** Deployments exist without blocking (fail open until ready, spec §6.2); blocking can be turned on at `readyAt`. */
  | { state: 'CREATED' | 'WAITING'; readyAt: string }
  | { state: 'STOPPED' | 'OWNER_ACTION_REQUIRED' | 'UNREAD' }
  /** Draft mode only: the store already has deployments; anything further is left to the next publish. */
  | { state: 'DEFERRED' };

/** One run's in-memory journal; the store's own Function deployments are the durable truth. */
function memoryJournal(): FunctionSetupJournal {
  const reserved = new Set<string>();
  return {
    reserve(operation) {
      if (reserved.has(operation)) throw new Error('Function setup step already reserved');
      reserved.add(operation);
      return true;
    },
    settle() {},
    finish() {},
  };
}

/**
 * Deploys the app's cart transform and validation on a store that has neither, without blockOnFailure:
 * Shopify may not run a new store's Functions for a while, and a blocking deployment it cannot run fails
 * every cart (spec §6.2). The first staff draft write (`mode: 'draft'`) starts that wait early, with the
 * first publish as the fallback. Only a publish, once the wait has passed, turns blocking on; a draft write
 * never changes a store that has deployments. A store whose deployments block is never changed.
 * Anything else partial, foreign, duplicated or drifted is left for the owner. The Function IDs are the
 * ones the store itself lists for this app; writes use the reviewed handles only.
 */
export async function ensureStoreFunctions(input: {
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  transport: PublicationAdminTransport;
  clock: () => Date;
  /** Rechecks the installation and staff grant; returns how long both stay current (at most 30 s). */
  verifyAuthority: () => Promise<Date>;
  /** `draft`: create only (a staff draft write); `publish` (default): create, or turn blocking on. */
  mode?: 'draft' | 'publish';
}): Promise<AutomaticFunctionResult> {
  let owned: Awaited<ReturnType<ReturnType<typeof createFunctionOwnershipReconciler>['read']>>;
  try {
    owned = await createFunctionOwnershipReconciler({ transport: input.transport, clock: input.clock }).read(
      input.tenant,
      input.expected,
    );
  } catch {
    // Unreadable with this staff member's token: nothing is known, so nothing is written here.
    return { state: 'UNREAD' };
  }
  if (owned.transform === 'present' && owned.validation === 'present') return { state: 'PRESENT' };
  if (owned.transform === 'unknown' || owned.validation === 'unknown') return { state: 'UNREAD' };
  if (owned.transform !== 'missing' || owned.validation !== 'missing') {
    if (input.mode === 'draft') return { state: 'DEFERRED' };
    // Deployed without blocking, or a promotion that stopped part-way: re-read and continue from the store.
    const promoted = await promoteOwnedFunctionBlocking({
      tenant: input.tenant,
      expected: input.expected,
      transport: input.transport,
      clock: input.clock,
      verifyAuthority: input.verifyAuthority,
    });
    switch (promoted.outcome) {
      case 'BLOCKING':
        return { state: 'PRESENT' };
      case 'PROMOTED':
        return { state: 'PROMOTED' };
      case 'WAITING':
        return { state: 'WAITING', readyAt: promoted.readyAt };
      default:
        return { state: promoted.outcome };
    }
  }
  const transform = owned.observation?.transform?.functionId;
  const validation = owned.observation?.validation?.functionId;
  if (!transform || !validation) return { state: 'OWNER_ACTION_REQUIRED' };
  const result = await provisionOwnedFunctions({
    tenant: input.tenant,
    expected: input.expected,
    functionIds: { transform, validation },
    transport: input.transport,
    journal: memoryJournal(),
    clock: input.clock,
    verifyAuthority: input.verifyAuthority,
    verifyClosingAuthority: input.verifyAuthority,
  });
  return result.classification === 'FUNCTIONS_VERIFIED'
    ? { state: 'CREATED', readyAt: new Date(input.clock().getTime() + FUNCTION_BLOCKING_WAIT_MS).toISOString() }
    : { state: 'STOPPED' };
}
