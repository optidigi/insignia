import { createFunctionOwnershipReconciler, type ExpectedFunctionOwnership } from './function-ownership.js';
import { createFunctionProvisioningPort } from './function-provision.js';
import { jsonObject } from './json-object.js';
import { isStaffRefusal, type PublicationAdminTransport, type PublicationTenant } from './publication-admin.js';

type Operation = 'READ_PRESTATE' | 'CREATE_TRANSFORM' | 'READ_TRANSFORM' | 'CREATE_VALIDATION' | 'READ_FINAL';
export type FunctionSetupReadback = { transformId: string | null; validationId: string | null };
export type FunctionSetupJournal = {
  /** Synchronous fsync before transport dispatch; throws on repeat. */
  reserve(operation: Operation): boolean;
  settle(operation: Operation, outcome: 'ACK' | 'STOP', evidence?: string | FunctionSetupReadback | null): void;
  finish(classification: 'FUNCTIONS_VERIFIED' | 'FUNCTION_SETUP_STOPPED'): void;
};
function requireFact(value: unknown): asserts value {
  if (!value) throw new Error('function_setup_stopped');
}

/** verifyAuthority must independently check release, install and staff authority. Proves deployment presence,
 * not signing readiness. A half-finished creation is completed: both fail open until promoted. */
export async function provisionOwnedFunctions(input: {
  tenant: PublicationTenant;
  expected: ExpectedFunctionOwnership;
  functionIds: Readonly<{ transform: string; validation: string }>;
  transport: PublicationAdminTransport;
  journal: FunctionSetupJournal;
  clock: () => Date;
  /** Returns the earliest expiry of the independently qualified facts. */
  verifyAuthority: () => Promise<Date>;
  /** Cannot extend earlier freshness. */
  verifyClosingAuthority: () => Promise<Date>;
}) {
  input = {
    ...input,
    tenant: { ...input.tenant },
    expected: { ...input.expected },
    functionIds: { ...input.functionIds },
  };
  const flags = {
    transformAttempted: false,
    validationAttempted: false,
    transformAcknowledged: false,
    validationAcknowledged: false,
  };
  let classification: 'FUNCTIONS_VERIFIED' | 'FUNCTION_SETUP_STOPPED' = 'FUNCTION_SETUP_STOPPED';
  let receiptDurable = false;
  let staffRefused = false;
  /** The new-store wait starts at the newest non-blocking `createdAt`. */
  let newestCreatedAt: string | null = null;
  let deadline = 0;
  const start = input.clock().getTime();
  const live = () => {
    const now = input.clock().getTime();
    requireFact(Number.isFinite(now) && now >= start && now < deadline);
  };
  async function authority() {
    const before = input.clock().getTime();
    deadline = (await input.verifyAuthority()).getTime();
    requireFact(Number.isFinite(deadline) && deadline <= before + 30_000);
    live();
  }
  /** `expected`: after a creation, the deployment IDs the store must list (null: none). */
  async function snapshot(
    operation: Operation,
    expected: Record<'transform' | 'validation', string | null> = { transform: null, validation: null },
  ) {
    await authority();
    requireFact(input.journal.reserve(operation) === true);
    let body: unknown;
    const reconciler = createFunctionOwnershipReconciler({
      clock: input.clock,
      transport: {
        async execute(request) {
          live();
          const response = await input.transport.execute(request);
          body = response.body;
          return response;
        },
      },
    });
    const owned = await reconciler.readDeployments(input.tenant, input.expected);
    live();
    requireFact(
      owned.functionIds.transform === input.functionIds.transform &&
        owned.functionIds.validation === input.functionIds.validation,
    );
    const data = jsonObject(jsonObject(body)?.data);
    const transforms = jsonObject(data?.cartTransforms)?.nodes;
    const validations = jsonObject(data?.validations)?.nodes;
    requireFact(
      Array.isArray(transforms) && Array.isArray(validations) && transforms.length <= 1 && validations.length <= 1,
    );
    // No foreign deployment may be silently ignored by the ownership filter.
    requireFact(transforms.every((item) => jsonObject(item)?.functionId === input.functionIds.transform));
    requireFact(
      validations.every((item) => jsonObject(jsonObject(item)?.shopifyFunction)?.id === input.functionIds.validation),
    );
    const deployed = (presence: string) => presence === 'present' || presence === 'non_blocking';
    requireFact(
      (deployed(owned.transform) || owned.transform === 'missing') &&
        (deployed(owned.validation) || owned.validation === 'missing'),
    );
    requireFact(
      deployed(owned.transform) === (transforms.length === 1) &&
        deployed(owned.validation) === (validations.length === 1),
    );
    requireFact(
      transforms.every(
        (item) =>
          typeof jsonObject(item)?.id === 'string' &&
          /^gid:\/\/shopify\/CartTransform\/[1-9][0-9]*$/.test(String(jsonObject(item)?.id)),
      ),
    );
    requireFact(
      validations.every(
        (item) =>
          typeof jsonObject(item)?.id === 'string' &&
          /^gid:\/\/shopify\/Validation\/[1-9][0-9]*$/.test(String(jsonObject(item)?.id)),
      ),
    );
    const evidence: FunctionSetupReadback = {
      transformId: transforms.length ? String(jsonObject(transforms[0])?.id) : null,
      validationId: validations.length ? String(jsonObject(validations[0])?.id) : null,
    };
    const half = (one: string, other: string) => one === 'non_blocking' && other === 'missing';
    const exact =
      operation === 'READ_PRESTATE'
        ? (deployed(owned.transform) && deployed(owned.validation)) ||
          (owned.transform === 'missing' && owned.validation === 'missing') ||
          half(owned.transform, owned.validation) ||
          half(owned.validation, owned.transform)
        : (['transform', 'validation'] as const).every((kind) =>
            expected[kind] === null
              ? owned[kind] === 'missing'
              : owned[kind] === 'non_blocking' &&
                evidence[kind === 'transform' ? 'transformId' : 'validationId'] === expected[kind],
          );
    input.journal.settle(operation, exact ? 'ACK' : 'STOP', evidence);
    requireFact(exact);
    const createdAt = [owned.deployments?.transform, owned.deployments?.validation].flatMap((item) =>
      item && !item.blockOnFailure ? [Date.parse(item.createdAt)] : [],
    );
    return {
      transform: owned.transform,
      validation: owned.validation,
      transformId: evidence.transformId,
      validationId: evidence.validationId,
      newestCreatedAt: createdAt.length ? new Date(Math.max(...createdAt)).toISOString() : null,
    };
  }
  try {
    const provision = createFunctionProvisioningPort({
      transport: input.transport,
      appKey: input.expected.appKey,
      functionIds: input.functionIds,
    });
    const before = await snapshot('READ_PRESTATE');
    newestCreatedAt = before.newestCreatedAt;
    if (before.transform !== 'missing' && before.validation !== 'missing') {
      classification = 'FUNCTIONS_VERIFIED';
    } else {
      const ids: Record<'transform' | 'validation', string | null> = {
        transform: before.transformId,
        validation: before.validationId,
      };
      for (const kind of (['transform', 'validation'] as const).filter((item) => before[item] === 'missing')) {
        await authority();
        const operation = kind === 'transform' ? 'CREATE_TRANSFORM' : 'CREATE_VALIDATION';
        const result = await provision.create(kind, input.tenant, () => {
          live();
          requireFact(input.journal.reserve(operation) === true);
          flags[kind === 'transform' ? 'transformAttempted' : 'validationAttempted'] = true;
          return true;
        });
        flags[kind === 'transform' ? 'transformAcknowledged' : 'validationAcknowledged'] = true;
        ids[kind] = result.id;
        input.journal.settle(operation, 'ACK', result.id);
        newestCreatedAt = (await snapshot(kind === 'transform' ? 'READ_TRANSFORM' : 'READ_FINAL', ids)).newestCreatedAt;
      }
      classification = 'FUNCTIONS_VERIFIED';
    }
    deadline = Math.min(deadline, (await input.verifyClosingAuthority()).getTime());
    live();
  } catch (error) {
    staffRefused = isStaffRefusal(error);
    classification = 'FUNCTION_SETUP_STOPPED';
  }
  try {
    input.journal.finish(classification);
    receiptDurable = true;
  } catch {
    classification = 'FUNCTION_SETUP_STOPPED';
  }
  return Object.freeze({
    classification,
    ...flags,
    staffRefused,
    newestCreatedAt: classification === 'FUNCTIONS_VERIFIED' ? newestCreatedAt : null,
    receiptDurable,
    retryAuthorized: false as const,
    publicationReady: false as const,
  });
}
