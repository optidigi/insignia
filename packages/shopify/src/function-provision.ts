import {
  FUNCTION_TRANSFORM_CREATE,
  FUNCTION_TRANSFORM_CREATE_BLOCKING,
  FUNCTION_TRANSFORM_DELETE,
  FUNCTION_VALIDATION_BLOCK,
  FUNCTION_VALIDATION_CREATE,
  type FunctionBlockingOperation,
  PublicationAdminError,
  type PublicationAdminRequest,
  type PublicationAdminTransport,
  type PublicationTenant,
} from './publication-admin.js';

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const fail = (kind: 'invalid_request' | 'not_dispatched' | 'user_error' | 'ambiguous_write'): never => {
  throw new PublicationAdminError(kind);
};
const gid = (type: string, value: unknown): value is string =>
  typeof value === 'string' && new RegExp(`^gid://shopify/${type}/[1-9][0-9]*$`).test(value);

/** One step of turning blocking on for a new store's deployments (spec §6.2). */
export type FunctionBlockingStep = 'validation_block' | 'transform_delete' | 'transform_create_blocking';
const STEPS: Record<FunctionBlockingStep, { operation: FunctionBlockingOperation; query: string; field: string }> = {
  validation_block: {
    operation: 'function_validation_block',
    query: FUNCTION_VALIDATION_BLOCK,
    field: 'validationUpdate',
  },
  transform_delete: {
    operation: 'function_transform_delete',
    query: FUNCTION_TRANSFORM_DELETE,
    field: 'cartTransformDelete',
  },
  transform_create_blocking: {
    operation: 'function_transform_create_blocking',
    query: FUNCTION_TRANSFORM_CREATE_BLOCKING,
    field: 'cartTransformCreate',
  },
};

/** Internal operator capability only. Fresh prestate, durable admission and exact readback belong to the owner workflow.
 * One dispatched attempt per kind or step; no retry or automatic compensation. */
export function createFunctionProvisioningPort(config: {
  transport: PublicationAdminTransport;
  appKey: string;
  functionIds: Readonly<{ transform: string; validation: string }>;
}) {
  if (
    !config?.transport ||
    typeof config.transport.execute !== 'function' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(config.appKey) ||
    !['transform', 'validation'].every(
      (kind) =>
        typeof config.functionIds?.[kind as 'transform' | 'validation'] === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9:/._-]{0,255}$/.test(config.functionIds[kind as 'transform' | 'validation']),
    ) ||
    config.functionIds.transform === config.functionIds.validation
  )
    fail('invalid_request');
  const ids = Object.freeze({ ...config.functionIds });
  const appKey = config.appKey;
  const attempted = new Set<string>();
  const ownedValidation = (item: Record<string, unknown>) => {
    const ref = record(item.shopifyFunction);
    return (
      item.enabled === true &&
      ref?.id === ids.validation &&
      ref.appKey === appKey &&
      ref.handle === 'insignia-experimental-v2-validation'
    );
  };
  /** Dispatches one fixed write at most once and returns its payload, or throws a classified failure. */
  async function dispatch(
    slot: string,
    request: Omit<PublicationAdminRequest, 'tenant'>,
    tenant: PublicationTenant,
    beforeSend: () => boolean,
    field: string,
    acknowledge: (payload: Record<string, unknown>) => { id: string },
  ): Promise<{ id: string }> {
    if (typeof beforeSend !== 'function') return fail('invalid_request');
    if (attempted.has(slot)) return fail('not_dispatched');
    let dispatched = false;
    try {
      const response = await config.transport.execute({ ...request, tenant }, () => {
        if (attempted.has(slot) || beforeSend() !== true) return false;
        attempted.add(slot);
        dispatched = true;
        return true;
      });
      if (!dispatched || response.status !== 200) return fail(dispatched ? 'ambiguous_write' : 'not_dispatched');
      const envelope = record(response.body);
      if (!envelope || envelope.errors !== undefined) return fail('ambiguous_write');
      const payload = record(record(envelope.data)?.[field]);
      if (!payload || !Array.isArray(payload.userErrors)) return fail('ambiguous_write');
      return acknowledge(payload);
    } catch (error) {
      if (!dispatched) throw error;
      if (error instanceof PublicationAdminError && error.kind === 'user_error') throw error;
      return fail('ambiguous_write');
    }
  }
  /** A rejection needs an explicit absent result; anything else after dispatch is ambiguous. */
  function item(payload: Record<string, unknown>, key: string): Record<string, unknown> {
    const raw = payload[key];
    if ((payload.userErrors as unknown[]).length) return fail(raw === null ? 'user_error' : 'ambiguous_write');
    return record(raw) ?? fail('ambiguous_write');
  }
  return {
    /** Creates a new store's deployment without blockOnFailure (fail open until ready). */
    async create(
      kind: 'transform' | 'validation',
      tenant: PublicationTenant,
      beforeSend: () => boolean,
    ): Promise<{ id: string }> {
      if (!['transform', 'validation'].includes(kind)) return fail('invalid_request');
      return dispatch(
        kind,
        {
          operation: kind === 'transform' ? 'function_transform_create' : 'function_validation_create',
          query: kind === 'transform' ? FUNCTION_TRANSFORM_CREATE : FUNCTION_VALIDATION_CREATE,
          variables: {},
        },
        tenant,
        beforeSend,
        kind === 'transform' ? 'cartTransformCreate' : 'validationCreate',
        (payload) => {
          const created = item(payload, kind === 'transform' ? 'cartTransform' : 'validation');
          if (
            !gid(kind === 'transform' ? 'CartTransform' : 'Validation', created.id) ||
            created.blockOnFailure !== false ||
            (kind === 'transform' ? created.functionId !== ids.transform : !ownedValidation(created))
          )
            return fail('ambiguous_write');
          return Object.freeze({ id: created.id });
        },
      );
    },
    /** One step of turning blocking on; `id` names the existing deployment for block and delete. */
    async promote(
      step: FunctionBlockingStep,
      tenant: PublicationTenant,
      beforeSend: () => boolean,
      id?: string,
    ): Promise<{ id: string }> {
      if (!Object.hasOwn(STEPS, step)) return fail('invalid_request');
      const { operation, query, field } = STEPS[step];
      if (
        step === 'transform_create_blocking'
          ? id !== undefined
          : !gid(step === 'validation_block' ? 'Validation' : 'CartTransform', id)
      )
        return fail('invalid_request');
      return dispatch(step, { operation, query, variables: id ? { id } : {} }, tenant, beforeSend, field, (payload) => {
        if (step === 'transform_delete') {
          if ((payload.userErrors as unknown[]).length)
            return fail(payload.deletedId === null ? 'user_error' : 'ambiguous_write');
          if (payload.deletedId !== id) return fail('ambiguous_write');
          return Object.freeze({ id: id as string });
        }
        const updated = item(payload, step === 'validation_block' ? 'validation' : 'cartTransform');
        if (
          updated.blockOnFailure !== true ||
          (step === 'validation_block'
            ? updated.id !== id || !ownedValidation(updated)
            : !gid('CartTransform', updated.id) || updated.functionId !== ids.transform)
        )
          return fail('ambiguous_write');
        return Object.freeze({ id: updated.id as string });
      });
    },
  };
}
