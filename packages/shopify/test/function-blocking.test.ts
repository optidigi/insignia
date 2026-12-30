import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { FUNCTION_BLOCKING_WAIT_MS, promoteOwnedFunctionBlocking } from '../src/function-blocking.js';
import { PublicationAdminError, type PublicationAdminTransport } from '../src/publication-admin.js';

const tenant = {
  shopId: 'synthetic',
  installationGeneration: '3',
  shopifyShopId: 'gid://shopify/Shop/101',
  appId: '123',
};
const expected = {
  appKey: 'synthetic-client',
  transformInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
  validationInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
};
const NOW = Date.parse('2026-12-13T18:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const functionRef = { id: 'validation-id', handle: 'insignia-experimental-v2-validation', appKey: expected.appKey };
type Deployment = { id: string; blockOnFailure: boolean; createdAt: string };

function store(initial: { transform?: Deployment | null; validation?: Deployment | null; foreign?: boolean }) {
  const state = { transform: initial.transform ?? null, validation: initial.validation ?? null };
  const writes: string[] = [];
  let next = 200;
  const ignore = new Set<string>();
  const meanwhile = new Map<string, () => void>();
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
                  apiVersion: '2026-07',
                  inputQuery: null,
                },
                { ...functionRef, apiType: 'cart_checkout_validation', apiVersion: '2026-07', inputQuery: null },
              ]),
              cartTransforms: connection([
                ...(state.transform ? [{ ...state.transform, functionId: 'transform-id' }] : []),
                ...(initial.foreign ? [{ ...deployment('transform', true, 99), functionId: 'foreign-id' }] : []),
              ]),
              validations: connection(
                state.validation ? [{ ...state.validation, enabled: true, shopifyFunction: functionRef }] : [],
              ),
            },
          },
        };
      if (!beforeSend?.()) throw new Error('not admitted');
      writes.push(request.operation);
      const applies = !ignore.has(request.operation);
      if (request.operation === 'function_validation_block') {
        const validation = { ...state.validation!, blockOnFailure: true };
        if (applies) state.validation = validation;
        meanwhile.get(request.operation)?.();
        return {
          status: 200,
          body: {
            data: {
              validationUpdate: {
                validation: { ...validation, enabled: true, shopifyFunction: functionRef },
                userErrors: [],
              },
            },
          },
        };
      }
      if (request.operation === 'function_transform_delete') {
        const deletedId = state.transform?.id;
        if (applies) state.transform = null;
        return { status: 200, body: { data: { cartTransformDelete: { deletedId, userErrors: [] } } } };
      }
      if (request.operation === 'function_transform_create_blocking') {
        const created = { id: `gid://shopify/CartTransform/${next++}`, blockOnFailure: true, createdAt: ago(0) };
        if (applies) state.transform = created;
        return {
          status: 200,
          body: {
            data: {
              cartTransformCreate: { cartTransform: { ...created, functionId: 'transform-id' }, userErrors: [] },
            },
          },
        };
      }
      throw new Error(`unexpected ${request.operation}`);
    },
  };
  return { state, writes, transport, ignore, meanwhile };
}
const run = (transport: PublicationAdminTransport, authority = NOW + 25_000) =>
  promoteOwnedFunctionBlocking({
    tenant,
    expected,
    transport,
    clock: () => new Date(NOW),
    verifyAuthority: async () => new Date(authority),
  });
const deployment = (kind: 'transform' | 'validation', blocking: boolean, minutes: number): Deployment => ({
  id: kind === 'transform' ? 'gid://shopify/CartTransform/101' : 'gid://shopify/Validation/102',
  blockOnFailure: blocking,
  createdAt: ago(minutes),
});

test('the wait is thirty minutes from Shopify’s own creation time', () => {
  expect(FUNCTION_BLOCKING_WAIT_MS).toBe(30 * 60_000);
});

test('new deployments younger than the wait stay non-blocking and report when they can block', async () => {
  const s = store({ transform: deployment('transform', false, 12), validation: deployment('validation', false, 11) });
  expect(await run(s.transport)).toEqual({ outcome: 'WAITING', readyAt: '2026-12-13T18:19:00.000Z' });
  expect(s.writes).toEqual([]);
});

test('after the wait, the validation blocks and the transform is replaced by a blocking one', async () => {
  const s = store({ transform: deployment('transform', false, 31), validation: deployment('validation', false, 31) });
  expect(await run(s.transport)).toEqual({ outcome: 'PROMOTED' });
  expect(s.writes).toEqual([
    'function_validation_block',
    'function_transform_delete',
    'function_transform_create_blocking',
  ]);
  expect(s.state).toMatchObject({
    validation: { id: 'gid://shopify/Validation/102', blockOnFailure: true },
    transform: { id: 'gid://shopify/CartTransform/200', blockOnFailure: true },
  });
  expect(await run(s.transport)).toEqual({ outcome: 'BLOCKING' });
  expect(s.writes).toHaveLength(3);
});

test('a store that already blocks is never changed', async () => {
  const s = store({ transform: deployment('transform', true, 9000), validation: deployment('validation', true, 9000) });
  expect(await run(s.transport)).toEqual({ outcome: 'BLOCKING' });
  expect(s.writes).toEqual([]);
});

test('a promotion stopped part-way resumes from what the store shows', async () => {
  const deleted = store({ transform: null, validation: deployment('validation', true, 40) });
  expect(await run(deleted.transport)).toEqual({ outcome: 'PROMOTED' });
  expect(deleted.writes).toEqual(['function_transform_create_blocking']);

  const blocked = store({
    transform: deployment('transform', false, 40),
    validation: deployment('validation', true, 40),
  });
  expect(await run(blocked.transport)).toEqual({ outcome: 'PROMOTED' });
  expect(blocked.writes).toEqual(['function_transform_delete', 'function_transform_create_blocking']);
});

test('a write Shopify refuses to this staff member is named as such, and the next publisher goes on from there', async () => {
  const s = store({ transform: deployment('transform', false, 40), validation: deployment('validation', false, 40) });
  const employee: PublicationAdminTransport = {
    async execute(request, beforeSend) {
      if (request.operation === 'function_transform_delete') {
        expect(beforeSend?.()).toBe(true);
        throw new PublicationAdminError('staff_refused');
      }
      return s.transport.execute(request, beforeSend);
    },
  };
  expect(await run(employee)).toEqual({ outcome: 'STAFF_REFUSED' });
  expect(s.state.transform?.blockOnFailure).toBe(false);
  expect(await run(s.transport)).toEqual({ outcome: 'PROMOTED' });
});

test('a write whose readback disagrees stops before the next write', async () => {
  const s = store({ transform: deployment('transform', false, 31), validation: deployment('validation', false, 31) });
  s.ignore.add('function_validation_block');
  expect(await run(s.transport)).toEqual({ outcome: 'STOPPED' });
  expect(s.writes).toEqual(['function_validation_block']);
});

test('blocking the validation must leave the transform exactly as it was, or the pass stops', async () => {
  const changes: Record<string, (state: ReturnType<typeof store>['state']) => void> = {
    replaced: (state) => {
      state.transform = { ...deployment('transform', false, 31), id: 'gid://shopify/CartTransform/150' };
    },
    deleted: (state) => {
      state.transform = null;
    },
    blocking: (state) => {
      state.transform = deployment('transform', true, 31);
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    const s = store({ transform: deployment('transform', false, 31), validation: deployment('validation', false, 31) });
    s.meanwhile.set('function_validation_block', () => change(s.state));
    expect(await run(s.transport), name).toEqual({ outcome: 'STOPPED' });
    expect(s.writes, name).toEqual(['function_validation_block']);
  }
});

test('expired authority stops before any write', async () => {
  const s = store({ transform: deployment('transform', false, 31), validation: deployment('validation', false, 31) });
  expect(await run(s.transport, NOW - 1)).toEqual({ outcome: 'STOPPED' });
  expect(s.writes).toEqual([]);
});

test('any other partial state is left to the owner', async () => {
  for (const initial of [
    { transform: null, validation: deployment('validation', false, 40) },
    { transform: deployment('transform', true, 40), validation: null },
    { transform: deployment('transform', false, 40), validation: null },
    { transform: null, validation: deployment('validation', true, 40), foreign: true },
  ]) {
    const s = store(initial);
    expect(await run(s.transport)).toEqual({ outcome: 'OWNER_ACTION_REQUIRED' });
    expect(s.writes).toEqual([]);
  }
});
