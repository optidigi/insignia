import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { PublicationAdminTransport } from '@insignia/shopify';
import { ensureStoreFunctions } from '../../src/server/admin/function-automatic.ts';

const tenant = {
  shopId: 'second-store-tenant',
  installationGeneration: '3',
  shopifyShopId: 'gid://shopify/Shop/101',
  appId: '123',
};
const expected = {
  appKey: 'synthetic-client',
  observationVersion: 2 as const,
  transformInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
  validationInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
};
const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
const functionRef = { id: 'validation-id', handle: 'insignia-experimental-v2-validation', appKey: expected.appKey };
const START = Date.parse('2026-12-13T16:44:27Z');
type Deployment = { id: string; blockOnFailure: boolean; createdAt: string };

/** A store whose own deployments are the only state, as on Shopify; `now` is its clock. */
function store(initial: { transform?: boolean; validation?: boolean; foreign?: boolean } = {}) {
  const clock = { now: START };
  const existing = (id: string): Deployment => ({ id, blockOnFailure: true, createdAt: '2026-11-01T00:00:00Z' });
  const state: { transform: Deployment | null; validation: Deployment | null } = {
    transform: initial.transform ? existing('gid://shopify/CartTransform/7') : null,
    validation: initial.validation ? existing('gid://shopify/Validation/8') : null,
  };
  const writes: string[] = [];
  let next = 20;
  const created = (type: string, blockOnFailure: boolean): Deployment => ({
    id: `gid://shopify/${type}/${next++}`,
    blockOnFailure,
    createdAt: new Date(clock.now).toISOString(),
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
                  apiVersion: '2026-07',
                  inputQuery: null,
                },
                { ...functionRef, apiType: 'cart_checkout_validation', apiVersion: '2026-07', inputQuery: null },
              ]),
              cartTransforms: connection(state.transform ? [transform()] : []),
              validations: connection(state.validation ? [validation()] : []),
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
const run = (s: ReturnType<typeof store>, mode?: 'draft') =>
  ensureStoreFunctions({
    tenant,
    expected,
    transport: s.transport,
    clock: () => new Date(s.clock.now),
    verifyAuthority: async () => new Date(s.clock.now + 25_000),
    ...(mode ? { mode } : {}),
  });

test('a new store’s first publish creates both Functions without blocking, so ordinary carts keep working', async () => {
  const s = store();
  assert.deepEqual(await run(s), { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.deepEqual(s.writes, ['function_transform_create', 'function_validation_create']);
  assert.equal(s.state.transform?.blockOnFailure, false);
  assert.equal(s.state.validation?.blockOnFailure, false);
});

test('until the wait has passed a publish changes nothing and says when the store is ready', async () => {
  const s = store();
  await run(s);
  s.clock.now += 29 * 60_000;
  assert.deepEqual(await run(s), { state: 'WAITING', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.equal(s.writes.length, 2);
});

test('the first publish after the wait turns blocking on for both, then nothing more', async () => {
  const s = store();
  await run(s);
  s.clock.now += 30 * 60_000;
  assert.deepEqual(await run(s), { state: 'PROMOTED' });
  assert.deepEqual(s.writes.slice(2), [
    'function_validation_block',
    'function_transform_delete',
    'function_transform_create_blocking',
  ]);
  assert.equal(s.state.transform?.blockOnFailure, true);
  assert.equal(s.state.validation?.blockOnFailure, true);
  assert.deepEqual(await run(s), { state: 'PRESENT' });
  assert.equal(s.writes.length, 5);
});

test('an existing store that already blocks is never changed', async () => {
  const s = store({ transform: true, validation: true });
  assert.deepEqual(await run(s), { state: 'PRESENT' });
  assert.deepEqual(s.writes, []);
});

test('a blocking validation without a transform, as a stopped promotion leaves it, gets a blocking transform', async () => {
  const s = store({ validation: true });
  assert.deepEqual(await run(s), { state: 'PROMOTED' });
  assert.deepEqual(s.writes, ['function_transform_create_blocking']);
});

test('any other partial or foreign deployment is left to the owner, with no write', async () => {
  for (const initial of [{ transform: true }, { transform: true, validation: true, foreign: true }]) {
    const s = store(initial);
    assert.deepEqual(await run(s), { state: 'OWNER_ACTION_REQUIRED' }, JSON.stringify(initial));
    assert.deepEqual(s.writes, []);
  }
});

test('expired authority stops before any write', async () => {
  const s = store();
  const result = await ensureStoreFunctions({
    tenant,
    expected,
    transport: s.transport,
    clock: () => new Date(s.clock.now),
    verifyAuthority: async () => new Date(s.clock.now - 1),
  });
  assert.deepEqual(result, { state: 'STOPPED' });
  assert.deepEqual(s.writes, []);
});

test('an unreadable store is left to verification, with no write', async () => {
  const transport: PublicationAdminTransport = {
    async execute() {
      return { status: 403, body: {} };
    },
  };
  const s = { ...store(), transport };
  assert.deepEqual(await run(s), { state: 'UNREAD' });
});

test('the first draft write starts the wait early but never turns blocking on; the next publish does', async () => {
  const s = store();
  assert.deepEqual(await run(s, 'draft'), { state: 'CREATED', readyAt: '2026-12-13T17:14:27.000Z' });
  assert.deepEqual(s.writes, ['function_transform_create', 'function_validation_create']);
  s.clock.now += 45 * 60_000;
  assert.deepEqual(await run(s, 'draft'), { state: 'DEFERRED' });
  assert.equal(s.writes.length, 2, 'A draft write never changes deployed Functions');
  assert.deepEqual(await run(s), { state: 'PROMOTED' });
});

test('a draft write leaves blocking and partial stores alone', async () => {
  for (const initial of [{ transform: true, validation: true }, { validation: true }, { transform: true }]) {
    const s = store(initial);
    const result = await run(s, 'draft');
    assert.ok(['PRESENT', 'DEFERRED'].includes(result.state), JSON.stringify(result));
    assert.deepEqual(s.writes, []);
  }
});
