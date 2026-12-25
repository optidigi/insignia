import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PublicationAdminTransport } from '@insignia/shopify';
import { PRODUCTION } from '../../../../../scripts/release/profile-fixture.mts';

/** A store whose own deployments are the only state, as on Shopify, for the automatic Function setup tests. */
export const tenant = {
  shopId: 'second-store-tenant',
  installationGeneration: '3',
  shopifyShopId: 'gid://shopify/Shop/101',
  appId: '123',
};
export const expected = {
  appKey: 'synthetic-client',
  observationVersion: 2 as const,
  transformInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
  validationInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
};
const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const functionRef = { id: 'validation-id', handle: 'insignia-experimental-v2-validation', appKey: expected.appKey };
export const START = Date.parse('2026-12-13T16:44:27Z');
type Deployment = { id: string; blockOnFailure: boolean; createdAt: string };

/** A store whose own deployments are the only state, as on Shopify; `now` is its clock. */
/** `true`: an existing blocking deployment; `'non_blocking'`: one left by a half-finished creation 40 minutes
 * ago. `skewMs`: how far Shopify's createdAt is from the server clock. */
export function store(
  initial: {
    transform?: boolean | 'non_blocking';
    validation?: boolean | 'non_blocking';
    foreign?: boolean;
    /** Another app's cart transform or validation listed beside ours. */
    otherAppTransform?: boolean;
    otherAppValidation?: boolean;
    skewMs?: number;
  } = {},
) {
  const clock = { now: START };
  const existing = (id: string, kind: true | 'non_blocking'): Deployment =>
    kind === true
      ? { id, blockOnFailure: true, createdAt: '2026-11-01T00:00:00Z' }
      : { id, blockOnFailure: false, createdAt: new Date(START - 40 * 60_000).toISOString() };
  const state: { transform: Deployment | null; validation: Deployment | null } = {
    transform: initial.transform ? existing('gid://shopify/CartTransform/7', initial.transform) : null,
    validation: initial.validation ? existing('gid://shopify/Validation/8', initial.validation) : null,
  };
  const writes: string[] = [];
  let next = 20;
  const created = (type: string, blockOnFailure: boolean): Deployment => ({
    id: `gid://shopify/${type}/${next++}`,
    blockOnFailure,
    createdAt: new Date(clock.now + (initial.skewMs ?? 0)).toISOString(),
  });
  const transform = () => ({ ...state.transform, functionId: initial.foreign ? 'foreign-id' : 'transform-id' });
  const validation = () => ({ ...state.validation, enabled: true, shopifyFunction: functionRef });
  const transport: PublicationAdminTransport = {
    async execute(request, beforeSend) {
      if (request.operation === 'function_ownership')
        return {
          status: 200,
          body: {
            data: {
              shop: { id: tenant.shopifyShopId },
              shopifyFunctions: connection([
                {
                  id: 'transform-id',
                  handle: 'insignia-experimental-v2-transform',
                  appKey: expected.appKey,
                  apiType: 'cart_transform',
                  apiVersion: PRODUCTION.functions.apiVersion,
                  inputQuery: null,
                },
                {
                  ...functionRef,
                  apiType: 'cart_checkout_validation',
                  apiVersion: PRODUCTION.functions.apiVersion,
                  inputQuery: null,
                },
              ]),
              cartTransforms: connection([
                ...(state.transform ? [transform()] : []),
                ...(initial.otherAppTransform
                  ? [
                      {
                        id: 'gid://shopify/CartTransform/99',
                        functionId: 'other-app-transform',
                        blockOnFailure: true,
                        createdAt: '2026-11-01T00:00:00Z',
                      },
                    ]
                  : []),
              ]),
              validations: connection([
                ...(state.validation ? [validation()] : []),
                ...(initial.otherAppValidation
                  ? [
                      {
                        id: 'gid://shopify/Validation/98',
                        enabled: true,
                        blockOnFailure: true,
                        createdAt: '2026-11-01T00:00:00Z',
                        shopifyFunction: { id: 'other-app-validation', handle: 'other', appKey: 'other-app' },
                      },
                    ]
                  : []),
              ]),
            },
          },
        };
      assert.ok(beforeSend?.(), 'every write is admitted first');
      writes.push(request.operation);
      switch (request.operation) {
        case 'function_transform_create':
        case 'function_transform_create_blocking':
          state.transform = created('CartTransform', request.operation === 'function_transform_create_blocking');
          return {
            status: 200,
            body: { data: { cartTransformCreate: { cartTransform: transform(), userErrors: [] } } },
          };
        case 'function_validation_create':
          state.validation = created('Validation', false);
          return { status: 200, body: { data: { validationCreate: { validation: validation(), userErrors: [] } } } };
        case 'function_validation_block':
          if (!state.validation) throw new Error('no validation to block');
          state.validation = { ...state.validation, blockOnFailure: true };
          return { status: 200, body: { data: { validationUpdate: { validation: validation(), userErrors: [] } } } };
        case 'function_transform_delete': {
          const deletedId = state.transform?.id;
          state.transform = null;
          return { status: 200, body: { data: { cartTransformDelete: { deletedId, userErrors: [] } } } };
        }
        default:
          throw new Error(`unexpected ${request.operation}`);
      }
    },
  };
  return { transport, writes, state, clock };
}
