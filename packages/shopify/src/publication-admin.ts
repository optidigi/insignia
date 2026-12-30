import { isUsableCredential, SHOPIFY_ADMIN_API_VERSION } from '@insignia/application';
import type { AdminCredentialSource } from './contextual-pricing.js';
import { jsonObject } from './json-object.js';

export type PublicationField = 'public_config' | 'registration' | 'policy';
export type PublicationTenant = {
  shopId: string;
  installationGeneration: string;
  shopifyShopId: string;
  appId: string;
};
export type PublicationTarget = PublicationTenant & { field: PublicationField; productId?: string };
export type PublicationObserved = {
  ownerId: string;
  namespace: string;
  key: string;
  type: 'json' | 'single_line_text_field';
  value: string;
  compareDigest: string;
};
export type PublicationFailureKind =
  | 'invalid_request'
  | 'credential_missing'
  | 'credential_inactive'
  | 'reauth_required'
  | 'unauthorized'
  | 'forbidden'
  /** The app may, this staff member may not. For a write: Shopify answered that it did nothing. */
  | 'staff_refused'
  | 'throttled'
  | 'not_dispatched'
  | 'network_or_timeout'
  | 'provider_unavailable'
  | 'graphql_error'
  | 'user_error'
  | 'cas_conflict'
  | 'provider_shape'
  | 'owner_mismatch'
  | 'readback_mismatch'
  | 'ambiguous_write';

/** Deliberately carries no provider message, body, token or metafield value. */
export class PublicationAdminError extends Error {
  constructor(
    readonly kind: PublicationFailureKind,
    readonly status?: number,
  ) {
    super(`Shopify publication Admin operation failed: ${kind}`);
    this.name = 'PublicationAdminError';
  }
}

export const isStaffRefusal = (error: unknown): boolean =>
  error instanceof PublicationAdminError && error.kind === 'staff_refused';

export const FUNCTION_OWNERSHIP_QUERY = `query InsigniaOwnedFunctions {
  shop { id }
  currentAppInstallation { id app { id apiKey } accessScopes { handle } }
  shopifyFunctions(first: 25) {
    nodes { id handle appKey apiVersion apiType inputQuery }
    pageInfo { hasNextPage }
  }
  cartTransforms(first: 25) {
    nodes { id functionId blockOnFailure createdAt }
    pageInfo { hasNextPage }
  }
  validations(first: 25) {
    nodes { id enabled blockOnFailure createdAt shopifyFunction { id handle appKey } }
    pageInfo { hasNextPage }
  }
}`;
/** No merchant-supplied handles or metafields. A new store's deployments fail open until ready (spec §6.2). */
export const FUNCTION_TRANSFORM_CREATE = `mutation InsigniaCreateOwnedTransform {
  cartTransformCreate(functionHandle: "insignia-experimental-v2-transform", blockOnFailure: false) {
    cartTransform { id functionId blockOnFailure }
    userErrors { code }
  }
}`;
export const FUNCTION_VALIDATION_CREATE = `mutation InsigniaCreateOwnedValidation {
  validationCreate(validation: { functionHandle: "insignia-experimental-v2-validation", title: "Insignia", enable: true, blockOnFailure: false }) {
    validation { id enabled blockOnFailure shopifyFunction { id handle appKey } }
    userErrors { code }
  }
}`;
/** Omitted ValidationUpdateInput fields default to false, so title and enable are always sent. */
export const FUNCTION_VALIDATION_BLOCK = `mutation InsigniaBlockOwnedValidation($id: ID!) {
  validationUpdate(id: $id, validation: { title: "Insignia", enable: true, blockOnFailure: true }) {
    validation { id enabled blockOnFailure shopifyFunction { id handle appKey } }
    userErrors { code }
  }
}`;
/** Neither 2026-07 nor 2026-10 has cartTransformUpdate: blocking is turned on by replacing the deployment. */
export const FUNCTION_TRANSFORM_DELETE = `mutation InsigniaDeleteOwnedTransform($id: ID!) {
  cartTransformDelete(id: $id) {
    deletedId
    userErrors { code }
  }
}`;
export const FUNCTION_TRANSFORM_CREATE_BLOCKING = `mutation InsigniaCreateBlockingTransform {
  cartTransformCreate(functionHandle: "insignia-experimental-v2-transform", blockOnFailure: true) {
    cartTransform { id functionId blockOnFailure }
    userErrors { code }
  }
}`;
const READ_SHOP = `query InsigniaReadPublicConfig {
  shop { id field: metafield(namespace: "$app", key: "insignia_public_config_v2") {
    owner { ... on Shop { id } } namespace key type value compareDigest
  } }
}`;
const READ_REGISTRATION = `query InsigniaReadRegistration($productId: ID!) {
  node(id: $productId) { __typename ... on Product {
    id field: metafield(namespace: "$app", key: "insignia_registration_v2") {
      owner { ... on Product { id } } namespace key type value compareDigest
    }
  } }
}`;
const READ_POLICY = `query InsigniaReadPolicy($productId: ID!) {
  node(id: $productId) { __typename ... on Product {
    id field: metafield(namespace: "$app", key: "insignia_policy_v2") {
      owner { ... on Product { id } } namespace key type value compareDigest
    }
  } }
}`;
const SET = `mutation InsigniaSetMetafield($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { owner { ... on Shop { id } ... on Product { id } }
      namespace key type value compareDigest }
    userErrors { code }
  }
}`;

const READ_PRODUCT_FIELDS = `query InsigniaReadProductFields($after: String) {
  shop { id }
  products(first: 50, after: $after, sortKey: ID) {
    nodes { id createdAt
      registration: metafield(namespace: "$app", key: "insignia_registration_v2") { value updatedAt }
      policy: metafield(namespace: "$app", key: "insignia_policy_v2") { value updatedAt }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
/** No compare-and-set (2026-10): only for products that a fence keeps every publication away from. */
const DELETE_PRODUCT_FIELDS = `mutation InsigniaDeleteProductFields($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    deletedMetafields { ownerId key }
    userErrors { field }
  }
}`;

export type PublicationAdminRequest = {
  operation:
    | 'read_product_fields'
    | 'delete_product_fields'
    | 'read_shop'
    | 'read_product'
    | 'set'
    | 'function_ownership'
    | 'function_transform_create'
    | 'function_validation_create'
    | FunctionBlockingOperation;
  tenant: Omit<PublicationTenant, 'appId'>;
  query: string;
  variables: Record<string, unknown>;
};
export type FunctionBlockingOperation =
  'function_validation_block' | 'function_transform_delete' | 'function_transform_create_blocking';
/** Each needs a final admission callback. */
const FUNCTION_WRITES: Record<string, string> = {
  function_transform_create: FUNCTION_TRANSFORM_CREATE,
  function_validation_create: FUNCTION_VALIDATION_CREATE,
  function_validation_block: FUNCTION_VALIDATION_BLOCK,
  function_transform_delete: FUNCTION_TRANSFORM_DELETE,
  function_transform_create_blocking: FUNCTION_TRANSFORM_CREATE_BLOCKING,
};
export interface PublicationAdminTransport {
  execute(request: PublicationAdminRequest, beforeSend?: () => boolean): Promise<{ status: number; body: unknown }>;
}

const FIELDS = {
  public_config: { key: 'insignia_public_config_v2', type: 'json', read: READ_SHOP },
  registration: { key: 'insignia_registration_v2', type: 'single_line_text_field', read: READ_REGISTRATION },
  policy: { key: 'insignia_policy_v2', type: 'single_line_text_field', read: READ_POLICY },
} as const;
const fail = (kind: PublicationFailureKind): never => {
  throw new PublicationAdminError(kind);
};
const gid = (type: string, value: unknown): boolean =>
  typeof value === 'string' && new RegExp(`^gid://shopify/${type}/[1-9][0-9]*$`).test(value);
function validPolicyValue(field: PublicationField, value: string): boolean {
  if (field === 'public_config') {
    try {
      return jsonObject(JSON.parse(value)) !== null;
    } catch {
      return false;
    }
  }
  const parts = value.match(/^([0-9a-f]{32}):([1-9][0-9]*):([a-z]+)$/);
  if (!parts || value.length > 64 || Number(parts[2]) > 0xffff_ffff) return false;
  return field === 'registration'
    ? parts[3] === 'pending' || parts[3] === 'ready'
    : parts[3] === 'required' || parts[3] === 'optional';
}

function assertTarget(input: PublicationTarget): { ownerId: string; definition: (typeof FIELDS)[PublicationField] } {
  if (
    !input ||
    !Object.hasOwn(FIELDS, input.field) ||
    typeof input.shopId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(input.shopId) ||
    !/^[1-9][0-9]*$/.test(input.installationGeneration) ||
    !gid('Shop', input.shopifyShopId) ||
    !/^[1-9][0-9]*$/.test(input.appId)
  )
    fail('invalid_request');
  if (input.field === 'public_config') {
    if (input.productId !== undefined) fail('invalid_request');
  } else if (!gid('Product', input.productId)) fail('invalid_request');
  return {
    ownerId: input.field === 'public_config' ? input.shopifyShopId : (input.productId ?? fail('invalid_request')),
    definition: FIELDS[input.field],
  };
}

const errorCodes = (body: unknown): unknown[] => {
  const errors = jsonObject(body)?.errors;
  return Array.isArray(errors) ? errors.map((error: unknown) => jsonObject(jsonObject(error)?.extensions)?.code) : [];
};

/** The mutation's own result is null. Anything else next to an error may have been written. */
const wroteNothing = (body: unknown): boolean => {
  const data = jsonObject(body)?.data;
  const results = Object.values(jsonObject(data) ?? {});
  return data === null || (results.length > 0 && results.every((result) => result === null));
};

export function unwrapAdminAnswer(response: { status: number; body: unknown }): Record<string, unknown> {
  if (!response || !Number.isInteger(response.status)) return fail('provider_shape');
  if (response.status === 401) return fail('unauthorized');
  if (response.status === 403) throw new PublicationAdminError('forbidden', response.status);
  if (response.status === 429) return fail('throttled');
  if (response.status >= 500) return fail('provider_unavailable');
  if (response.status !== 200) throw new PublicationAdminError('graphql_error', response.status);
  const body = jsonObject(response.body);
  if (!body) return fail('provider_shape');
  if (body.errors !== undefined) {
    if (!Array.isArray(body.errors) || body.errors.length === 0) return fail('provider_shape');
    const codes = errorCodes(body);
    if (codes.includes('THROTTLED') || codes.includes('MAX_COST_EXCEEDED')) return fail('throttled');
    if (codes.includes('ACCESS_DENIED')) return fail('forbidden');
    return fail('graphql_error');
  }
  return jsonObject(body.data) ?? fail('provider_shape');
}

function observed(raw: unknown, target: PublicationTarget, ownerId: string): PublicationObserved {
  const field = jsonObject(raw);
  const definition = FIELDS[target.field];
  if (!field) return fail('provider_shape');
  const actualOwner = jsonObject(field.owner)?.id;
  if (actualOwner !== ownerId) return fail('owner_mismatch');
  const expectedNamespace = `app--${target.appId}`;
  if (
    field.namespace !== expectedNamespace ||
    field.key !== definition.key ||
    field.type !== definition.type ||
    typeof field.value !== 'string' ||
    typeof field.compareDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(field.compareDigest)
  )
    return fail('provider_shape');
  return {
    ownerId,
    namespace: expectedNamespace,
    key: definition.key,
    type: definition.type,
    value: field.value,
    compareDigest: field.compareDigest,
  };
}

async function execute(
  transport: PublicationAdminTransport,
  request: PublicationAdminRequest,
  beforeSend?: () => boolean,
) {
  try {
    return await transport.execute(request, beforeSend);
  } catch (error) {
    if (error instanceof PublicationAdminError) throw error;
    return fail('network_or_timeout');
  }
}

/** Field identity is never caller-selectable. */
export function createPublicationAdminAdapter(config: { transport: PublicationAdminTransport }) {
  if (!config?.transport || typeof config.transport.execute !== 'function') fail('invalid_request');
  const transport = config.transport;
  const read = async (target: PublicationTarget): Promise<PublicationObserved | null> => {
    const { ownerId, definition } = assertTarget(target);
    const response = await execute(transport, {
      operation: target.field === 'public_config' ? 'read_shop' : 'read_product',
      tenant: target,
      query: definition.read,
      variables: target.field === 'public_config' ? {} : { productId: target.productId },
    });
    const data = unwrapAdminAnswer(response);
    const resource = jsonObject(target.field === 'public_config' ? data.shop : data.node);
    if (!resource) return fail('provider_shape');
    if (target.field !== 'public_config' && resource.__typename !== 'Product') return fail('owner_mismatch');
    if (resource.id !== ownerId) return fail('owner_mismatch');
    if (resource.field === null) return null;
    return observed(resource.field, target, ownerId);
  };
  return {
    read,
    async set(
      input: PublicationTarget & { value: string; compareDigest: string | null },
      beforeSend?: () => boolean,
    ): Promise<{
      kind: 'applied' | 'applied_after_ambiguous_response';
      observed: PublicationObserved;
    }> {
      const { ownerId, definition } = assertTarget(input);
      if (
        typeof input.value !== 'string' ||
        Buffer.byteLength(input.value, 'utf8') > 9_000 ||
        input.value.length === 0 ||
        (input.compareDigest !== null &&
          (typeof input.compareDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.compareDigest)))
      )
        fail('invalid_request');
      if (!validPolicyValue(input.field, input.value)) fail('invalid_request');
      const request: PublicationAdminRequest = {
        operation: 'set',
        tenant: input,
        query: SET,
        variables: {
          metafields: [
            {
              ownerId,
              namespace: '$app',
              key: definition.key,
              type: definition.type,
              value: input.value,
              compareDigest: input.compareDigest,
            },
          ],
        },
      };
      let acknowledged: PublicationObserved | null = null;
      try {
        const data = unwrapAdminAnswer(await execute(transport, request, beforeSend));
        const result = jsonObject(data.metafieldsSet) ?? fail('provider_shape');
        const errors = result.userErrors;
        const fields = result.metafields;
        if (!Array.isArray(errors) || !Array.isArray(fields)) return fail('provider_shape');
        if (errors.length) {
          const codes = errors.map((entry: unknown) => jsonObject(entry)?.code);
          if (codes.includes('STALE_OBJECT') || codes.includes('INVALID_COMPARE_DIGEST')) fail('cas_conflict');
          if (codes.includes('APP_NOT_AUTHORIZED')) fail('forbidden');
          fail('user_error');
        }
        if (fields.length !== 1) fail('provider_shape');
        acknowledged = observed(fields[0], input, ownerId);
        if (acknowledged.value !== input.value) fail('readback_mismatch');
      } catch (error) {
        if (
          !(error instanceof PublicationAdminError) ||
          !['network_or_timeout', 'provider_unavailable'].includes(error.kind)
        )
          throw error;
        // A timeout or 5xx may have committed. Read once; never issue a second blind mutation.
        let after: PublicationObserved | null;
        try {
          after = await read(input);
        } catch {
          return fail('ambiguous_write');
        }
        if (after?.value === input.value) return { kind: 'applied_after_ambiguous_response', observed: after };
        return fail('ambiguous_write');
      }
      let after: PublicationObserved | null;
      try {
        after = await read(input);
      } catch (error) {
        if (
          error instanceof PublicationAdminError &&
          // A refused read says nothing about the write before it.
          !['network_or_timeout', 'provider_unavailable', 'throttled', 'staff_refused'].includes(error.kind)
        )
          throw error;
        return fail('ambiguous_write');
      }
      if (!after || after.value !== input.value || after.compareDigest !== acknowledged.compareDigest)
        return fail('readback_mismatch');
      return { kind: 'applied', observed: after };
    },
  };
}

export type ProductFields = {
  productId: string;
  registration: string | null;
  policy: string | null;
  /** Milliseconds; null without fields. */
  createdAt: number;
  writtenAt: number | null;
};
export function createLeftoverProductFieldsAdapter(config: { transport: PublicationAdminTransport }) {
  type Tenant = PublicationAdminRequest['tenant'];
  return {
    /** `busy`: under half of the shop's Admin API budget is left, so its own requests need the rest. */
    async read(
      tenant: Tenant,
      after: string | null,
    ): Promise<{ products: ProductFields[]; next: string | null; busy: boolean }> {
      const response = await execute(config.transport, {
        operation: 'read_product_fields',
        tenant,
        query: READ_PRODUCT_FIELDS,
        variables: { after },
      });
      // Shopify's own fault can arrive as a 200. It says nothing about the cursor, so it must not read as a refusal.
      if (errorCodes(response.body).includes('INTERNAL_SERVER_ERROR')) return fail('provider_unavailable');
      const data = unwrapAdminAnswer(response);
      const cost = jsonObject(jsonObject(jsonObject(response.body)?.extensions)?.cost);
      const budget = jsonObject(cost?.throttleStatus);
      const busy = Number(budget?.currentlyAvailable) < Number(budget?.maximumAvailable) / 2;
      if (jsonObject(data.shop)?.id !== tenant.shopifyShopId) return fail('owner_mismatch');
      const page = jsonObject(data.products);
      const info = jsonObject(page?.pageInfo);
      if (!Array.isArray(page?.nodes) || typeof info?.hasNextPage !== 'boolean') return fail('provider_shape');
      const value = (field: unknown): string | null => {
        if (field === null) return null;
        const text = jsonObject(field)?.value;
        return typeof text === 'string' ? text : fail('provider_shape');
      };
      const time = (text: unknown): number => {
        const at = typeof text === 'string' ? Date.parse(text) : Number.NaN;
        return Number.isFinite(at) ? at : fail('provider_shape');
      };
      const products = page.nodes.map((raw: unknown) => {
        const node = jsonObject(raw);
        if (!node || !gid('Product', node.id)) return fail('provider_shape');
        const written = [node.registration, node.policy]
          .filter((field) => field !== null)
          .map((field) => time(jsonObject(field)?.updatedAt));
        return {
          productId: node.id as string,
          registration: value(node.registration),
          policy: value(node.policy),
          createdAt: time(node.createdAt),
          writtenAt: written.length ? Math.max(...written) : null,
        };
      });
      if (!info.hasNextPage) return { products, next: null, busy };
      const next = info.endCursor;
      if (typeof next !== 'string' || !next || next.length > 512 || next === after) return fail('provider_shape');
      return { products, next, busy };
    },
    /** `beforeSend` is the last check before sending; once it answered true, any failure is ambiguous. */
    async remove(tenant: Tenant, productIds: readonly string[], beforeSend: () => boolean): Promise<void> {
      const data = unwrapAdminAnswer(
        await execute(
          config.transport,
          {
            operation: 'delete_product_fields',
            tenant,
            query: DELETE_PRODUCT_FIELDS,
            variables: {
              metafields: productIds.flatMap((ownerId) =>
                [FIELDS.registration.key, FIELDS.policy.key].map((key) => ({ ownerId, namespace: '$app', key })),
              ),
            },
          },
          beforeSend,
        ),
      );
      const errors = jsonObject(data.metafieldsDelete)?.userErrors;
      if (!Array.isArray(errors)) fail('provider_shape');
      if ((errors as unknown[]).length) fail('user_error');
    },
  };
}

const DOCUMENTS = new Set([
  READ_PRODUCT_FIELDS,
  DELETE_PRODUCT_FIELDS,
  READ_SHOP,
  READ_REGISTRATION,
  READ_POLICY,
  SET,
  FUNCTION_OWNERSHIP_QUERY,
  ...Object.values(FUNCTION_WRITES),
]);
const MAX_RESPONSE_BYTES = 128 * 1024;
function validWireVariables(request: PublicationAdminRequest): boolean {
  if (!request.tenant) return false;
  const variables = jsonObject(request.variables);
  if (!variables) return false;
  if (
    ['read_shop', 'function_ownership', 'function_transform_create', 'function_validation_create'].includes(
      request.operation,
    ) ||
    request.operation === 'function_transform_create_blocking'
  )
    return Object.keys(variables).length === 0;
  if (request.operation === 'function_validation_block' || request.operation === 'function_transform_delete')
    return (
      Object.keys(variables).length === 1 &&
      gid(request.operation === 'function_validation_block' ? 'Validation' : 'CartTransform', variables.id)
    );
  if (request.operation === 'read_product')
    return Object.keys(variables).length === 1 && gid('Product', variables.productId);
  if (request.operation === 'read_product_fields')
    return (
      Object.keys(variables).length === 1 &&
      (variables.after === null || (typeof variables.after === 'string' && variables.after.length <= 512))
    );
  if (request.operation === 'delete_product_fields')
    return (
      Object.keys(variables).length === 1 &&
      Array.isArray(variables.metafields) &&
      variables.metafields.length > 0 &&
      variables.metafields.length <= 100 &&
      variables.metafields.every((raw: unknown) => {
        const field = jsonObject(raw);
        return (
          !!field &&
          Object.keys(field).sort().join(',') === 'key,namespace,ownerId' &&
          field.namespace === '$app' &&
          gid('Product', field.ownerId) &&
          (field.key === FIELDS.registration.key || field.key === FIELDS.policy.key)
        );
      })
    );
  if (Object.keys(variables).length !== 1 || !Array.isArray(variables.metafields) || variables.metafields.length !== 1)
    return false;
  const field = jsonObject(variables.metafields[0]);
  if (
    !field ||
    Object.keys(field).sort().join(',') !== 'compareDigest,key,namespace,ownerId,type,value' ||
    field.namespace !== '$app'
  )
    return false;
  const definition = Object.values(FIELDS).find((entry) => entry.key === field.key);
  const fieldKind = Object.keys(FIELDS).find((key) => FIELDS[key as PublicationField].key === field.key) as
    | PublicationField
    | undefined;
  if (
    !definition ||
    !fieldKind ||
    definition.type !== field.type ||
    !(definition.key === FIELDS.public_config.key
      ? field.ownerId === request.tenant.shopifyShopId
      : gid('Product', field.ownerId)) ||
    typeof field.value !== 'string' ||
    !field.value ||
    Buffer.byteLength(field.value, 'utf8') > 9_000 ||
    !validPolicyValue(fieldKind, field.value) ||
    (field.compareDigest !== null &&
      (typeof field.compareDigest !== 'string' || !/^[a-f0-9]{64}$/.test(field.compareDigest)))
  )
    return false;
  return true;
}
/** The credential source must fence active installations. */
export function createPublicationAdminHttpTransport(config: {
  credentials: AdminCredentialSource;
  /** The token is a staff member's own, so a refusal can be about their rights. */
  staff?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}): PublicationAdminTransport {
  if (
    !config?.credentials ||
    typeof config.credentials.acquire !== 'function' ||
    (config.timeoutMs !== undefined &&
      (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 30_000))
  )
    fail('invalid_request');
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? (() => new Date());
  return {
    async execute(request, beforeSend) {
      if (
        !request ||
        !DOCUMENTS.has(request.query) ||
        (request.operation === 'read_shop' && request.query !== READ_SHOP) ||
        (request.operation === 'read_product' &&
          request.query !== READ_REGISTRATION &&
          request.query !== READ_POLICY) ||
        (request.operation === 'set' && request.query !== SET) ||
        (request.operation === 'read_product_fields' && request.query !== READ_PRODUCT_FIELDS) ||
        (request.operation === 'delete_product_fields' &&
          (request.query !== DELETE_PRODUCT_FIELDS || typeof beforeSend !== 'function')) ||
        (request.operation === 'function_ownership' && request.query !== FUNCTION_OWNERSHIP_QUERY) ||
        (Object.hasOwn(FUNCTION_WRITES, request.operation) && request.query !== FUNCTION_WRITES[request.operation]) ||
        ![
          'read_shop',
          'read_product',
          'read_product_fields',
          'delete_product_fields',
          'set',
          'function_ownership',
          ...Object.keys(FUNCTION_WRITES),
        ].includes(request.operation) ||
        (Object.hasOwn(FUNCTION_WRITES, request.operation) && typeof beforeSend !== 'function') ||
        !validWireVariables(request)
      )
        fail('invalid_request');
      const mutating =
        request.operation === 'set' ||
        request.operation === 'delete_product_fields' ||
        Object.hasOwn(FUNCTION_WRITES, request.operation);
      const target = request.tenant;
      if (
        !target ||
        typeof target.shopId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(target.shopId) ||
        !/^[1-9][0-9]*$/.test(target.installationGeneration) ||
        !gid('Shop', target.shopifyShopId)
      )
        fail('invalid_request');
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      let sent = false;
      const failureBeforeSend = () =>
        mutating && !sent ? ('not_dispatched' as const) : ('network_or_timeout' as const);
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true;
          controller.abort();
          // The injected fetch or stream may ignore AbortSignal. Never wait for cancellation.
          void reader?.cancel().catch(() => {});
          reject(new PublicationAdminError(failureBeforeSend()));
        }, config.timeoutMs ?? 8_000);
      });
      try {
        const fetchAndRead = async () => {
          let credential: Awaited<ReturnType<AdminCredentialSource['acquire']>>;
          try {
            credential = await config.credentials.acquire({
              shopId: target.shopId,
              installationGeneration: target.installationGeneration,
            });
          } catch {
            return fail(failureBeforeSend());
          }
          if (credential.kind !== 'usable') {
            if (credential.kind === 'missing') return fail('credential_missing');
            if (credential.kind === 'inactive') return fail('credential_inactive');
            if (credential.kind === 'reauth_required') return fail('reauth_required');
            return fail(mutating ? 'not_dispatched' : 'provider_unavailable');
          }
          if (!isUsableCredential(credential, now().getTime())) return fail('credential_inactive');
          const body = JSON.stringify({ query: request.query, variables: request.variables });
          if (Buffer.byteLength(body, 'utf8') > 16 * 1024) fail('invalid_request');
          // All awaited preparation is complete. This callback never enters provider JSON.
          if (expired) return fail(failureBeforeSend());
          if (mutating && beforeSend) {
            let approved = false;
            try {
              approved = beforeSend() === true;
            } catch {
              /* Refusal is known not sent. */
            }
            if (!approved) return fail('not_dispatched');
          }
          sent = true;
          const response = await fetchImpl(
            `https://${credential.shopDomain}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-shopify-access-token': credential.accessToken },
              body,
              signal: controller.signal,
              redirect: 'error',
            },
          );
          if (expired) {
            void response.body?.cancel().catch(() => {});
            return fail('network_or_timeout');
          }
          if (response.status !== 200) {
            await response.body?.cancel().catch(() => {});
            return { status: response.status, body: null };
          }
          if (!response.body) return fail('provider_shape');
          reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let length = 0;
          try {
            while (true) {
              const next = await reader.read();
              if (expired) return fail('network_or_timeout');
              if (next.done) break;
              length += next.value.byteLength;
              if (length > MAX_RESPONSE_BYTES) {
                await reader.cancel().catch(() => {});
                return fail('provider_shape');
              }
              chunks.push(next.value);
            }
          } finally {
            reader.releaseLock();
            reader = null;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as unknown;
          } catch {
            return fail('provider_shape');
          }
          if (config.staff && errorCodes(parsed).includes('ACCESS_DENIED') && (!mutating || wroteNothing(parsed)))
            return fail('staff_refused');
          return { status: 200, body: parsed };
        };
        return await Promise.race([fetchAndRead(), deadline]);
      } catch (error) {
        if (error instanceof PublicationAdminError) throw error;
        return fail(failureBeforeSend());
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
