import { createHash } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import {
  createFunctionOwnershipReconciler,
  type ExpectedFunctionOwnership,
  expectedReleaseFunctions,
} from '../src/function-ownership.js';
import type { PublicationAdminRequest } from '../src/publication-admin.js';
import { RUNTIME_RELEASE_PROFILES } from '../src/runtime-release-profile.js';
import { required } from './fixture-assertions.js';
import { STORE_INSTALLATION_ID, storeBody } from './store-body.js';

const tenant = {
  shopId: 'shop-internal-1',
  installationGeneration: '7',
  shopifyShopId: 'gid://shopify/Shop/101',
  appId: '12345',
};
const transformQuery = 'query Transform { shop { id } }';
const validationQuery = 'query Validation { shop { id } }';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const expected = {
  appKey: 'client-12345',
  transformInputQuerySha256: digest(transformQuery),
  validationInputQuerySha256: digest(validationQuery),
};
const fixture = () => ({
  data: {
    shop: { id: tenant.shopifyShopId },
    shopifyFunctions: {
      nodes: [
        {
          id: 'function-transform',
          handle: 'insignia-experimental-v2-transform',
          appKey: expected.appKey,
          apiVersion: '2026-07',
          apiType: 'cart_transform',
          inputQuery: transformQuery,
        },
        {
          id: 'function-validation',
          handle: 'insignia-experimental-v2-validation',
          appKey: expected.appKey,
          apiVersion: '2026-07',
          apiType: 'cart_checkout_validation',
          inputQuery: validationQuery,
        },
      ],
      pageInfo: { hasNextPage: false },
    },
    cartTransforms: {
      nodes: [{ id: 'gid://shopify/CartTransform/1', functionId: 'function-transform', blockOnFailure: true }],
      pageInfo: { hasNextPage: false },
    },
    validations: {
      nodes: [
        {
          id: 'gid://shopify/Validation/2',
          enabled: true,
          blockOnFailure: true,
          shopifyFunction: {
            id: 'function-validation',
            handle: 'insignia-experimental-v2-validation',
            appKey: expected.appKey,
          },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  },
});

const read = (body: unknown, expectation: ExpectedFunctionOwnership = expected) =>
  createFunctionOwnershipReconciler({ transport: { execute: async () => ({ status: 200, body }) } }).readDeployments(
    tenant,
    expectation,
  );
const ids = { transform: 'function-transform', validation: 'function-validation' };

describe('read-only owned Function reconciliation', () => {
  test('a query Shopify does not show is not compared; an unreadable one is refused', async () => {
    const body = fixture();
    for (const item of body.data.shopifyFunctions.nodes) Object.assign(item, { inputQuery: null });
    expect(await read(body)).toMatchObject({ transform: 'present', validation: 'present', functionIds: ids });
    Object.assign(required(body.data.shopifyFunctions.nodes[0]), { inputQuery: {} });
    expect(await read(body)).toMatchObject({ transform: 'unknown', functionIds: { transform: null } });
  });
  test('says why Shopify did not answer, and never what it wrote', async () => {
    for (const [code, kind] of [
      ['ACCESS_DENIED', 'forbidden'],
      ['THROTTLED', 'throttled'],
      ['INTERNAL_SERVER_ERROR', 'graphql_error'],
    ])
      await expect(read({ errors: [{ message: 'private', extensions: { code } }] })).rejects.toMatchObject({ kind });
  });
  test('proves both configured owned targets and observed input queries', async () => {
    expect(await read(fixture())).toMatchObject({ transform: 'present', validation: 'present' });
  });
  test('names our own Functions before anything deploys them, never foreign or ambiguous ones', async () => {
    const idle = fixture();
    idle.data.cartTransforms.nodes = [];
    idle.data.validations.nodes = [];
    expect(await read(idle)).toMatchObject({ transform: 'missing', validation: 'missing', functionIds: ids });
    const foreign = fixture();
    Object.assign(required(foreign.data.shopifyFunctions.nodes[0]), { appKey: 'other-app' });
    expect(await read(foreign)).toMatchObject({ transform: 'unknown', functionIds: { transform: null } });
    const duplicate = fixture();
    duplicate.data.shopifyFunctions.nodes.push({ ...required(duplicate.data.shopifyFunctions.nodes[0]) });
    expect(await read(duplicate)).toMatchObject({ transform: 'duplicate', functionIds: { transform: null } });
    const partial = fixture();
    partial.data.cartTransforms.pageInfo.hasNextPage = true;
    expect(await read(partial)).toMatchObject({
      transform: 'unknown',
      validation: 'unknown',
      functionIds: ids,
      deployments: null,
    });
  });
  test('a disabled or non-blocking deployment without a creation time is drift', async () => {
    const body = fixture();
    // Without a creation time the new-store wait cannot be measured, so it is drift, not non_blocking.
    Object.assign(required(body.data.cartTransforms.nodes[0]), { blockOnFailure: false });
    Object.assign(required(body.data.validations.nodes[0]), { enabled: false });
    expect(await read(body)).toMatchObject({ transform: 'drift', validation: 'drift', functionIds: ids });
  });
  test('our enabled deployments without blockOnFailure read non_blocking with their age, never present', async () => {
    const body = fixture();
    Object.assign(required(body.data.cartTransforms.nodes[0]), {
      blockOnFailure: false,
      createdAt: '2026-12-13T16:44:27Z',
    });
    Object.assign(required(body.data.validations.nodes[0]), {
      blockOnFailure: false,
      createdAt: '2026-12-13T16:44:28Z',
    });
    expect(await read(body)).toMatchObject({
      transform: 'non_blocking',
      validation: 'non_blocking',
      deployments: {
        transform: { id: 'gid://shopify/CartTransform/1', createdAt: '2026-12-13T16:44:27Z' },
        validation: { id: 'gid://shopify/Validation/2', createdAt: '2026-12-13T16:44:28Z' },
      },
    });
  });
  test('separates missing, duplicated, drifted and unread ownership', async () => {
    const body = fixture();
    body.data.cartTransforms.nodes = [];
    body.data.validations.nodes.push({ ...required(body.data.validations.nodes[0]) });
    expect(await read(body)).toMatchObject({ transform: 'missing', validation: 'duplicate' });
    const drifted = fixture();
    required(drifted.data.shopifyFunctions.nodes[0]).inputQuery = 'changed';
    expect(await read(drifted)).toMatchObject({ transform: 'drift', validation: 'present' });
    const unread = fixture();
    unread.data.shopifyFunctions.pageInfo.hasNextPage = true;
    expect(await read(unread)).toMatchObject({ transform: 'unknown', validation: 'unknown' });
  });
});

describe('Function API version follows the release build (2026-07 to 2026-10)', () => {
  const reportedAt = (transform: string, validation = transform) => {
    const body = fixture();
    Object.assign(required(body.data.shopifyFunctions.nodes[0]), { apiVersion: transform, inputQuery: null });
    Object.assign(required(body.data.shopifyFunctions.nodes[1]), { apiVersion: validation, inputQuery: null });
    return body;
  };
  const release = (apiVersion: '2026-07' | '2026-10') =>
    expectedReleaseFunctions(expected.appKey, {
      ...required(RUNTIME_RELEASE_PROFILES[0]).functions,
      apiVersion,
    });
  test('Functions are owned only at the version the release build names', async () => {
    const owned = { transform: 'present', validation: 'present' };
    const foreign = { transform: 'unknown', validation: 'present' };
    expect(await read(reportedAt('2026-10'), release('2026-10'))).toMatchObject(owned);
    expect(await read(reportedAt('2026-07'), release('2026-07'))).toMatchObject(owned);
    expect(await read(reportedAt('2026-10', '2026-07'), release('2026-07'))).toMatchObject(foreign);
    expect(await read(reportedAt('2026-07', '2026-10'), release('2026-10'))).toMatchObject(foreign);
  });
  test('without a release build both supported versions are accepted and no other', async () => {
    expect(await read(reportedAt('2026-07'))).toMatchObject({ transform: 'present', validation: 'present' });
    expect(await read(reportedAt('2026-10'))).toMatchObject({ transform: 'present', validation: 'present' });
    expect(await read(reportedAt('2027-01', '2026-04'))).toMatchObject({
      transform: 'unknown',
      validation: 'unknown',
    });
  });
});

test('one request answers for the app, its scopes and both Functions of a release', async () => {
  const build = required(RUNTIME_RELEASE_PROFILES[0]).functions;
  const body = storeBody({ ...tenant, appKey: expected.appKey, apiVersion: build.apiVersion });
  const execute = vi.fn(async (_request: PublicationAdminRequest) => ({ status: 200, body }));
  const read = () =>
    createFunctionOwnershipReconciler({
      transport: { execute },
      clock: () => new Date('2026-09-30T10:00:00Z'),
    }).readRelease(tenant, expectedReleaseFunctions(expected.appKey, build));
  expect(await read()).toEqual({
    shopId: tenant.shopId,
    installationGeneration: tenant.installationGeneration,
    observedAt: '2026-09-30T10:00:00.000Z',
    transform: 'present',
    validation: 'present',
    installation: { id: STORE_INSTALLATION_ID, missingScopes: [] },
  });
  expect(execute).toHaveBeenCalledTimes(1);
  // A store keeps a scope the app stopped requesting until someone opens the app there.
  body.data.currentAppInstallation.accessScopes.push({ handle: 'read_publications' });
  expect((await read()).installation?.missingScopes).toEqual([]);
  body.data.currentAppInstallation.accessScopes = [{ handle: 'read_products' }, { handle: 'read_orders' }];
  expect((await read()).installation?.missingScopes).toEqual([
    'write_products',
    'write_cart_transforms',
    'write_validations',
    'write_app_proxy',
  ]);
  body.data.currentAppInstallation.app.id = 'gid://shopify/App/999';
  expect((await read()).installation).toBeNull();
});
