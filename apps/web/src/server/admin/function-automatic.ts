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
  | { state: 'PRESENT' | 'PROMOTED' }
  /** Fail open until ready (spec §6.2). */
  | { state: 'CREATED' | 'WAITING'; readyAt: string }
  | { state: 'STOPPED' | 'STAFF_REFUSED' | 'OWNER_ACTION_REQUIRED' | 'UNREAD' }
  | { state: 'DEFERRED'; readyAt?: string };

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
 * Deploys without blockOnFailure: Shopify may not run a new store's Functions for a while, and a
 * blocking one it can't run fails every cart. Only a publish after the wait turns blocking on.
 */
export async function ensureStoreFunctions(input: {
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  transport: PublicationAdminTransport;
  clock: () => Date;
  verifyAuthority: () => Promise<Date>;
  mode?: 'draft' | 'publish';
  confirmCreation?: () => Promise<boolean>;
  onCreating?: () => void;
}): Promise<AutomaticFunctionResult> {
  let owned: Awaited<ReturnType<ReturnType<typeof createFunctionOwnershipReconciler>['readDeployments']>>;
  try {
    owned = await createFunctionOwnershipReconciler({
      transport: input.transport,
      clock: input.clock,
    }).readDeployments(input.tenant, input.expected);
  } catch {
    // Nothing is known, so nothing is written here.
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
      const pending = [owned.deployments?.transform, owned.deployments?.validation].flatMap((item) =>
        item && !item.blockOnFailure ? [Date.parse(item.createdAt) + FUNCTION_BLOCKING_WAIT_MS] : [],
      );
      const readyAt = pending.length ? Math.max(...pending) : Number.NaN;
      return Number.isFinite(readyAt) && input.clock().getTime() < readyAt
        ? { state: 'DEFERRED', readyAt: new Date(readyAt).toISOString() }
        : { state: 'DEFERRED' };
    }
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
  const transform = owned.functionIds.transform;
  const validation = owned.functionIds.validation;
  // Another app's cart transform or validation is left to the owner, decided before any
  // confirmation or write.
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
  } catch {}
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
  if (result.staffRefused) return { state: 'STAFF_REFUSED' };
  // The wait runs from Shopify's own createdAt of the newest non-blocking deployment (spec §6.2).
  const createdAt = Date.parse(result.newestCreatedAt ?? '');
  return result.classification === 'FUNCTIONS_VERIFIED' && Number.isFinite(createdAt)
    ? { state: 'CREATED', readyAt: new Date(createdAt + FUNCTION_BLOCKING_WAIT_MS).toISOString() }
    : { state: 'STOPPED' };
}
