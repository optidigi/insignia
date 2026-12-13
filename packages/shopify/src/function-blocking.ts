import {
  createFunctionOwnershipReconciler,
  type ExpectedFunctionOwnership,
  type FunctionDeploymentOwnership,
} from './function-ownership.js';
import { createFunctionProvisioningPort, type FunctionBlockingStep } from './function-provision.js';
import type { PublicationAdminTransport, PublicationTenant } from './publication-admin.js';

/**
 * How long a new store's deployments stay without blockOnFailure (spec §6.2, owner decision 13 December 2026).
 * Shopify exposes no signal that a deployment runs, so this is a wait measured from Shopify's own `createdAt`.
 * Three fresh staging stores (13 December 2026) first ran them after about 18 min, 6 s and 11.5 min; carts
 * failed exactly until that first run. Thirty minutes is about 1.7 times the longest window seen.
 */
export const FUNCTION_BLOCKING_WAIT_MS = 30 * 60_000;

export type FunctionBlockingResult =
  /** Both deployments block; nothing to do. */
  | { outcome: 'BLOCKING' }
  /** Non-blocking deployments younger than the wait; blocking can be turned on at `readyAt`. */
  | { outcome: 'WAITING'; readyAt: string }
  /** This pass turned blocking on for both. */
  | { outcome: 'PROMOTED' }
  /** Authority, a provider read or a write's readback failed; the next pass starts again from the store. */
  | { outcome: 'STOPPED' }
  /** Anything this procedure does not create: left to the owner, unchanged. */
  | { outcome: 'OWNER_ACTION_REQUIRED' };

const deployed = (presence: string) => presence === 'present' || presence === 'non_blocking';
/** Each pass makes at most three writes: block the validation, delete and recreate the transform. */
const MAX_WRITES = 3;

/**
 * Turns blocking on for a store's own deployments once the wait has passed. Every write follows a fresh
 * authority check and store read and is admitted only while that authority holds; the next read is its
 * readback. The store's deployments are the only state, so a stopped or repeated pass resumes safely.
 * A store that already blocks is never changed.
 */
export async function promoteOwnedFunctionBlocking(input: {
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  transport: PublicationAdminTransport;
  clock: () => Date;
  /** Rechecks the installation and staff grant; returns how long both stay current (at most 30 s). */
  verifyAuthority: () => Promise<Date>;
  waitMs?: number;
}): Promise<FunctionBlockingResult> {
  const waitMs = input.waitMs ?? FUNCTION_BLOCKING_WAIT_MS;
  const reconciler = createFunctionOwnershipReconciler({ transport: input.transport, clock: input.clock });
  let deadline = 0;
  const live = () => {
    const now = input.clock().getTime();
    return Number.isFinite(now) && now < deadline;
  };
  async function authority() {
    const before = input.clock().getTime();
    deadline = (await input.verifyAuthority()).getTime();
    if (!Number.isFinite(deadline) || deadline > before + 30_000 || !live()) throw new Error('authority');
  }
  async function read(): Promise<FunctionDeploymentOwnership> {
    const owned = await reconciler.readDeployments(input.tenant, input.expected);
    if (!live()) throw new Error('authority');
    return owned;
  }
  /** The next write for what the store shows, or a final outcome. */
  function next(owned: FunctionDeploymentOwnership): FunctionBlockingStep | FunctionBlockingResult {
    const { transform, validation } = owned;
    const ids = owned.deployments;
    if (transform === 'present' && validation === 'present') return { outcome: 'BLOCKING' };
    const promotable =
      (deployed(transform) && deployed(validation)) || (transform === 'missing' && validation === 'present');
    if (!promotable || !ids || ids.otherTransforms !== 0) return { outcome: 'OWNER_ACTION_REQUIRED' };
    const pending = [ids.transform, ids.validation].flatMap((item) => (item && !item.blockOnFailure ? [item] : []));
    const readyAt = Math.max(...pending.map((item) => Date.parse(item.createdAt) + waitMs));
    if (pending.length && input.clock().getTime() < readyAt)
      return { outcome: 'WAITING', readyAt: new Date(readyAt).toISOString() };
    if (validation === 'non_blocking') return 'validation_block';
    if (transform === 'non_blocking') return 'transform_delete';
    return 'transform_create_blocking';
  }
  /** What the store must show after a step's acknowledged write. */
  function settled(
    step: FunctionBlockingStep,
    owned: FunctionDeploymentOwnership,
    before: FunctionDeploymentOwnership,
    id: string,
  ) {
    const after = owned.deployments;
    if (owned.validation !== 'present') return false;
    if (step === 'validation_block')
      return (
        after?.validation?.id === id &&
        owned.transform === before.transform &&
        after.transform?.id === before.deployments?.transform?.id
      );
    if (step === 'transform_delete') return owned.transform === 'missing';
    return owned.transform === 'present' && after?.transform?.id === id;
  }
  try {
    await authority();
    let owned = await read();
    const first = next(owned);
    if (typeof first !== 'string') return first;
    const transformFunction = owned.observation?.transform?.functionId;
    const validationFunction = owned.observation?.validation?.functionId;
    if (!transformFunction || !validationFunction) return { outcome: 'OWNER_ACTION_REQUIRED' };
    const port = createFunctionProvisioningPort({
      transport: input.transport,
      appKey: input.expected.appKey,
      functionIds: { transform: transformFunction, validation: validationFunction },
    });
    for (let writes = 0; writes < MAX_WRITES; writes += 1) {
      const step = next(owned);
      if (typeof step !== 'string')
        return step.outcome === 'BLOCKING' ? { outcome: 'PROMOTED' } : { outcome: 'STOPPED' };
      const target =
        step === 'validation_block'
          ? owned.deployments?.validation?.id
          : step === 'transform_delete'
            ? owned.deployments?.transform?.id
            : undefined;
      const result = await port.promote(step, input.tenant, live, target);
      await authority();
      const before = owned;
      owned = await read();
      if (!settled(step, owned, before, result.id)) return { outcome: 'STOPPED' };
    }
    return owned.transform === 'present' && owned.validation === 'present'
      ? { outcome: 'PROMOTED' }
      : { outcome: 'STOPPED' };
  } catch {
    return { outcome: 'STOPPED' };
  }
}
