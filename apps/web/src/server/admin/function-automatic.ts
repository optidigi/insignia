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
  /** Draft mode only: the store already has deployments; anything further is left to the next publish.
   * `readyAt`: while non-blocking deployments are younger than the wait, when a publish can turn blocking on. */
  | { state: 'DEFERRED'; readyAt?: string };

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
 * every cart (spec §6.2). A half-finished creation (one non-blocking deployment of ours, the other
 * missing) is completed the same way. The first Home or editor view (`mode: 'draft'`, like a draft write) starts that wait
 * early, with the first publish as the fallback. Only a publish, once the wait has passed, turns blocking
 * on. Anything else partial, foreign, duplicated or drifted is left for the owner. The Function IDs are
 * the ones the store itself lists for this app; writes use the reviewed handles only.
 */
export async function ensureStoreFunctions(input: {
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  transport: PublicationAdminTransport;
  clock: () => Date;
  /** Rechecks the installation and staff grant; returns how long both stay current (at most 30 s). */
  verifyAuthority: () => Promise<Date>;
  /** `draft`: create only (a first Home or editor view, or a staff draft write); `publish` (default): create, or turn blocking on. */
  mode?: 'draft' | 'publish';
  /** Called once, only when a creation write is needed, before it: confirms the staff member with a fresh
   * online exchange (a draft write's own authority may be reused). False or a throw creates nothing. */
  confirmCreation?: () => Promise<boolean>;
  /** Called once, only when creation is about to write (after any confirmation): the wait starts about now. */
  onCreating?: () => void;
}): Promise<AutomaticFunctionResult> {
  let owned: Awaited<ReturnType<ReturnType<typeof createFunctionOwnershipReconciler>['readDeployments']>>;
  try {
    owned = await createFunctionOwnershipReconciler({
      transport: input.transport,
      clock: input.clock,
    }).readDeployments(input.tenant, input.expected);
  } catch {
    // Unreadable with this staff member's token: nothing is known, so nothing is written here.
    return { state: 'UNREAD' };
  }
  if (owned.transform === 'present' && owned.validation === 'present') return { state: 'PRESENT' };
  if (owned.transform === 'unknown' || owned.validation === 'unknown') return { state: 'UNREAD' };
  const half = (one: string, other: string) => one === 'non_blocking' && other === 'missing';
  const create =
    (owned.transform === 'missing' && owned.validation === 'missing') ||
    half(owned.transform, owned.validation) ||
    half(owned.validation, owned.transform);
  if (!create) {
    if (input.mode === 'draft') {
      // The wait the next publish would find, from the deployments just read (spec §6.2); no further read.
      const pending = [owned.deployments?.transform, owned.deployments?.validation].flatMap((item) =>
        item && !item.blockOnFailure ? [Date.parse(item.createdAt) + FUNCTION_BLOCKING_WAIT_MS] : [],
      );
      const readyAt = pending.length ? Math.max(...pending) : Number.NaN;
      return Number.isFinite(readyAt) && input.clock().getTime() < readyAt
        ? { state: 'DEFERRED', readyAt: new Date(readyAt).toISOString() }
        : { state: 'DEFERRED' };
    }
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
  // Another app's cart transform or validation is never ours to work around, and creation would refuse it on
  // every attempt: decided here, before any confirmation or write, and left to the owner.
  if (
    !transform ||
    !validation ||
    !owned.deployments ||
    owned.deployments.otherTransforms !== 0 ||
    owned.deployments.otherValidations !== 0
  )
    return { state: 'OWNER_ACTION_REQUIRED' };
  if (input.confirmCreation && !(await input.confirmCreation().catch(() => false))) return { state: 'UNREAD' };
  try {
    input.onCreating?.();
  } catch {
    /* Announcing never changes creation. */
  }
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
  // The wait runs from Shopify's own createdAt of the newest non-blocking deployment (spec §6.2).
  const createdAt = Date.parse(result.newestCreatedAt ?? '');
  return result.classification === 'FUNCTIONS_VERIFIED' && Number.isFinite(createdAt)
    ? { state: 'CREATED', readyAt: new Date(createdAt + FUNCTION_BLOCKING_WAIT_MS).toISOString() }
    : { state: 'STOPPED' };
}
