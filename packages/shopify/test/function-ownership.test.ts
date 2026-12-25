import { createHash } from 'node:crypto';
import type { ExpectedFunctionBuild } from '@insignia/application';
import { describe, expect, test, vi } from 'vitest';
import {
  createFunctionOwnershipReconciler,
  expectedFunctionOwnership,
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

describe('read-only owned Function reconciliation', () => {
  test('explicit v2 separates enabled instance identity from unavailable legacy query', async () => {
    const body = fixture();
    for (const item of body.data.shopifyFunctions.nodes) Object.assign(item, { inputQuery: null });
    const read = createFunctionOwnershipReconciler({
      transport: { execute: async () => ({ status: 200, body }) },
    }).read;
    const result = await read(tenant, { ...expected, observationVersion: 2 });
    expect(result).toMatchObject({
      transform: 'present',
      validation: 'present',
      runtimeIdentity: 'unverifiable',
      readiness: 'unknown',
      observation: { schemaVersion: 2, transform: { inputQuerySha256: null }, validation: { inputQuerySha256: null } },
    });
    expect(await read(tenant, expected)).toMatchObject({ transform: 'unknown', validation: 'unknown' });
    const first = required(body.data.shopifyFunctions.nodes[0]);
    if (!first) throw new Error('fixture Function missing');
    Object.assign(first, { inputQuery: {} });
    expect(await read(tenant, { ...expected, observationVersion: 2 })).toMatchObject({
      transform: 'unknown',
      observation: { transform: null },
    });
  });
  test('proves both configured owned targets and observed input queries', async () => {
    const execute = vi.fn(async (_request: PublicationAdminRequest) => ({ status: 200, body: fixture() }));
    const result = await createFunctionOwnershipReconciler({ transport: { execute } }).read(tenant, expected);
    expect(result).toMatchObject({
      transform: 'present',
      validation: 'present',
      runtimeIdentity: 'unverifiable',
      readiness: 'unknown',
    });
    expect(execute.mock.calls[0]?.[0]?.query).toContain('shopifyFunctions(first: 25)');
  });
  test('retains owned Function object identities for diagnostics before deployment activation', async () => {
    const body = fixture();
    body.data.cartTransforms.nodes = [];
    body.data.validations.nodes = [];
    const result = await createFunctionOwnershipReconciler({
      transport: { execute: async () => ({ status: 200, body }) },
      clock: () => new Date('2026-09-30T10:00:00Z'),
    }).read(tenant, expected);
    expect(result).toMatchObject({ transform: 'missing', validation: 'missing', runtimeIdentity: 'unverifiable' });
    expect(result.observation).toEqual({
      shopId: tenant.shopId,
      installationGeneration: '7',
      appClientId: 'client-12345',
      observedAt: '2026-09-30T10:00:00.000Z',
      transform: {
        functionId: 'function-transform',
        handle: 'insignia-experimental-v2-transform',
        apiType: 'cart_transform',
        apiVersion: '2026-07',
        inputQuerySha256: '61395cb64cd3ea1aa1e635cdba9b5fed6c48934b974488e74f66b70b6010db29',
      },
      validation: {
        functionId: 'function-validation',
        handle: 'insignia-experimental-v2-validation',
        apiType: 'cart_checkout_validation',
        apiVersion: '2026-07',
        inputQuerySha256: 'c60e4e89b25808b2b58f2c8c38567fe76ce0b019fa385c858d0c9059dc76a939',
      },
    });
    expect(JSON.stringify(result.observation)).not.toContain('wasm');
  });
  test('observations retain actual drifted API/query identity and exclude foreign or ambiguous objects', async () => {
    const read = (body: unknown) =>
      createFunctionOwnershipReconciler({
        transport: { execute: async () => ({ status: 200, body }) },
      }).read(tenant, expected);
    const drift = fixture();
    Object.assign(required(drift.data.shopifyFunctions.nodes[0]), { apiVersion: '2026-04', inputQuery: 'changed' });
    expect(await read(drift)).toMatchObject({
      transform: 'unknown',
      observation: {
        transform: {
          apiVersion: '2026-04',
          inputQuerySha256: 'd67e2e944994496c8d8ec76eed0cf9f09679448d584b532bebf941852a37f5ed',
        },
      },
    });
    const foreign = fixture();
    Object.assign(required(foreign.data.shopifyFunctions.nodes[0]), { appKey: 'other-app' });
    expect(await read(foreign)).toMatchObject({ transform: 'unknown', observation: { transform: null } });
    const duplicate = fixture();
    const first = required(duplicate.data.shopifyFunctions.nodes[0]);
    if (!first) throw new Error('fixture missing Function');
    duplicate.data.shopifyFunctions.nodes.push({ ...first });
    expect(await read(duplicate)).toMatchObject({ transform: 'duplicate', observation: { transform: null } });
    const partial = fixture();
    partial.data.cartTransforms.pageInfo.hasNextPage = true;
    expect(await read(partial)).toMatchObject({
      transform: 'unknown',
      validation: 'unknown',
      observation: { transform: { functionId: 'function-transform' } },
    });
  });
  test.each([undefined, 2] as const)(
    'profile %s retains enabled and block-on-failure deployment requirements',
    async (observationVersion) => {
      const body = fixture();
      // Without a creation time the new-store wait cannot be measured, so it is drift, not non_blocking.
      Object.assign(required(body.data.cartTransforms.nodes[0]), { blockOnFailure: false });
      Object.assign(required(body.data.validations.nodes[0]), { enabled: false });
      const result = await createFunctionOwnershipReconciler({
        transport: { execute: async () => ({ status: 200, body }) },
      }).read(tenant, { ...expected, ...(observationVersion === 2 ? { observationVersion } : {}) });
      expect(result).toMatchObject({
        transform: 'drift',
        validation: 'drift',
        observation: {
          transform: { functionId: 'function-transform' },
          validation: { functionId: 'function-validation' },
        },
      });
    },
  );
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
    const reconciler = createFunctionOwnershipReconciler({
      transport: { execute: async () => ({ status: 200, body }) },
    });
    // The release verifier checks read()'s exact keys, so deployments come only from readDeployments().
    expect(Object.keys(await reconciler.read(tenant, expected)).sort()).toEqual([
      'observation',
      'readiness',
      'runtimeIdentity',
      'transform',
      'validation',
    ]);
    const result = await reconciler.readDeployments(tenant, expected);
    expect(result).toMatchObject({
      transform: 'non_blocking',
      validation: 'non_blocking',
      deployments: {
        transform: { id: 'gid://shopify/CartTransform/1', createdAt: '2026-12-13T16:44:27Z' },
        validation: { id: 'gid://shopify/Validation/2', createdAt: '2026-12-13T16:44:28Z' },
      },
    });
  });
  test.each(['missing', 'unknown'] as const)(
    'a nullable legacy query reports %s without conferring artifact authority',
    async (presence) => {
      const body = fixture();
      for (const item of body.data.shopifyFunctions.nodes) Object.assign(item, { inputQuery: null });
      if (presence === 'missing') {
        body.data.cartTransforms.nodes = [];
        body.data.validations.nodes = [];
      }
      const result = await createFunctionOwnershipReconciler({
        transport: { execute: async () => ({ status: 200, body }) },
      }).read(tenant, expected);
      expect(result).toMatchObject({
        transform: presence,
        validation: presence,
        observation: { transform: null, validation: null },
        runtimeIdentity: 'unverifiable',
        readiness: 'unknown',
      });
    },
  );
  test('separates missing, duplicated, drifted and unverifiable ownership', async () => {
    const body = fixture();
    body.data.cartTransforms.nodes = [];
    const firstValidation = required(body.data.validations.nodes[0]);
    if (!firstValidation) throw new Error('fixture missing validation');
    body.data.validations.nodes.push({ ...firstValidation });
    const read = (snapshot: unknown) =>
      createFunctionOwnershipReconciler({
        transport: { execute: async () => ({ status: 200, body: snapshot }) },
      }).read(tenant, expected);
    expect(await read(body)).toMatchObject({ transform: 'missing', validation: 'duplicate', readiness: 'unknown' });
    const drifted = fixture();
    const firstFunction = required(drifted.data.shopifyFunctions.nodes[0]);
    if (!firstFunction) throw new Error('fixture missing Function');
    firstFunction.inputQuery = 'changed';
    expect(await read(drifted)).toMatchObject({ transform: 'drift', validation: 'present', readiness: 'unknown' });
    const unknown = fixture();
    unknown.data.shopifyFunctions.pageInfo.hasNextPage = true;
    expect(await read(unknown)).toMatchObject({ transform: 'unknown', validation: 'unknown', readiness: 'unknown' });
  });
});

describe('Function API version follows the release build (2026-07 to 2026-10)', () => {
  const reportedAt = (transform: string, validation = transform) => {
    const body = fixture();
    Object.assign(required(body.data.shopifyFunctions.nodes[0]), { apiVersion: transform, inputQuery: null });
    Object.assign(required(body.data.shopifyFunctions.nodes[1]), { apiVersion: validation, inputQuery: null });
    return body;
  };
  const build = (apiVersion: string): ExpectedFunctionBuild => {
    const identity = (kind: 'transform' | 'validation') => ({
      functionId: `function-${kind}`,
      handle: `insignia-experimental-v2-${kind}`,
      apiType: kind === 'transform' ? ('cart_transform' as const) : ('cart_checkout_validation' as const),
      apiVersion,
      inputQuerySha256: kind === 'transform' ? expected.transformInputQuerySha256 : expected.validationInputQuerySha256,
      wasmSha256: (kind === 'transform' ? 'c' : 'd').repeat(64),
    });
    return {
      shopId: tenant.shopId,
      installationGeneration: tenant.installationGeneration,
      appClientId: expected.appKey,
      schemaVersion: 2,
      sourceCommit: '1'.repeat(40),
      appVersionRef: 'active-reviewed',
      devPreviewRef: null,
      transform: identity('transform'),
      validation: identity('validation'),
      targetModules: {
        transform: { moduleId: 'module-transform', target: 'cart.transform.run', export: 'cart_transform_run' },
        validation: {
          moduleId: 'module-validation',
          target: 'cart.validations.generate.run',
          export: 'cart_validations_generate_run',
        },
      },
    };
  };
  const read = (
    body: unknown,
    expectation: Parameters<ReturnType<typeof createFunctionOwnershipReconciler>['read']>[1],
  ) =>
    createFunctionOwnershipReconciler({ transport: { execute: async () => ({ status: 200, body }) } }).read(
      tenant,
      expectation,
    );

  test('Functions Shopify reports at 2026-10 are owned when the release build names 2026-10', async () => {
    const result = await read(reportedAt('2026-10'), expectedFunctionOwnership(expected.appKey, build('2026-10')));
    expect(result).toMatchObject({ transform: 'present', validation: 'present' });
    expect(result.observation).toMatchObject({
      transform: { apiVersion: '2026-10' },
      validation: { apiVersion: '2026-10' },
    });
  });
  test('Functions at 2026-07 stay owned under a release build that names 2026-07', async () => {
    expect(
      await read(reportedAt('2026-07'), expectedFunctionOwnership(expected.appKey, build('2026-07'))),
    ).toMatchObject({ transform: 'present', validation: 'present' });
  });
  test('a Function at a version the release build does not name is not owned', async () => {
    expect(
      await read(reportedAt('2026-10', '2026-07'), expectedFunctionOwnership(expected.appKey, build('2026-07'))),
    ).toMatchObject({ transform: 'unknown', validation: 'present' });
    expect(
      await read(reportedAt('2026-07', '2026-10'), expectedFunctionOwnership(expected.appKey, build('2026-10'))),
    ).toMatchObject({ transform: 'unknown', validation: 'present' });
  });
  test('without a release build both supported versions are accepted and no other', async () => {
    const legacy = { ...expected, observationVersion: 2 as const };
    expect(await read(reportedAt('2026-07'), legacy)).toMatchObject({ transform: 'present', validation: 'present' });
    expect(await read(reportedAt('2026-10'), legacy)).toMatchObject({ transform: 'present', validation: 'present' });
    expect(await read(reportedAt('2027-01', '2026-04'), legacy)).toMatchObject({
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
