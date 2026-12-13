import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { collectFreshTrustedRelease, recordPhaseName } from './collector.mts';
import { fixture } from './collector-fixture.mts';

const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const {
  createFunctionOwnershipReconciler,
  FUNCTION_OWNERSHIP_QUERY,
}: typeof import('../../packages/shopify/dist/index.js') = await import(
  pathToFileURL(require.resolve('@insignia/shopify')).href
);

import baseline from '../../deployment/m5-runtime/native-function-module-baseline.json' with { type: 'json' };
import { required } from './validation.mts';

test('v2 collector accepts nullable native queries without altering observations', async () => {
  const f = await fixture();
  try {
    f.functions.observation.schemaVersion = 2;
    for (const kind of ['transform', 'validation'] as const) {
      const item = f.functions.observation[kind];
      item.functionId = required(baseline.find((m) => m.handle === item.handle)).registrationUuid;
      item.inputQuerySha256 = null;
    }
    const before = JSON.stringify(f.functions);
    const result = await collectFreshTrustedRelease(f.config, f.ports);
    assert.equal(result.classification, 'TRUSTED_RELEASE_COLLECT_APPEND_ACK');
    assert.equal(f.appends, 1);
    assert.equal(JSON.stringify(f.functions), before);
  } finally {
    await f.close();
  }
});

test('one original fresh observation set reaches unchanged append validation through durable reservations', async () => {
  const f = await fixture();
  try {
    const result = await collectFreshTrustedRelease(f.config, f.ports);
    assert.equal(result.classification, 'TRUSTED_RELEASE_COLLECT_APPEND_ACK');
    assert.equal(f.appends, 1);
    const receipt = await readFile(join(f.config.directory, 'observations.json'), 'utf8');
    assert.ok(!receipt.includes('SYNTHETIC_ACCESS_TOKEN') && !receipt.includes('a'.repeat(64)));
    const observations = JSON.parse(receipt);
    // Per-shop only: no app-wide version or module observation is collected or stored.
    assert.deepEqual(Object.keys(observations).sort(), ['inputDigest', 'readiness', 'recordId']);
    assert.equal(observations.readiness.functions.observation.observedAt, '2026-10-11T12:00:00.000Z');
    assert.equal(
      (await collectFreshTrustedRelease(f.config, f.ports)).classification,
      'TRUSTED_RELEASE_COLLECT_NOT_RESUMABLE',
    );
    assert.equal(f.appends, 1);
  } finally {
    await f.close();
  }
});

test('original reconciler requires complete exact query-bound native deployments before append', async () => {
  for (const failure of [
    null,
    'missing',
    'missing_validation',
    'non_blocking_transform',
    'non_blocking_validation',
    'duplicate',
    'drift',
    'partial',
  ]) {
    const f = await fixture();
    try {
      f.ports.readFunctions = async (_token, binding) => {
        const config = (handle: string) => required(baseline.find((m) => m.handle === handle)).config;
        const functions = [
          {
            id: 'synthetic-transform',
            handle: f.functions.observation.transform.handle,
            appKey: f.functions.observation.appClientId,
            apiVersion: '2026-07',
            apiType: 'cart_transform',
            inputQuery: required(required(config(f.functions.observation.transform.handle).targets)[0]).input_query,
          },
          {
            id: 'synthetic-validation',
            handle: f.functions.observation.validation.handle,
            appKey: f.functions.observation.appClientId,
            apiVersion: '2026-07',
            apiType: 'cart_checkout_validation',
            inputQuery: required(required(config(f.functions.observation.validation.handle).targets)[0]).input_query,
          },
        ];
        if (failure === 'drift') required(functions[0]).inputQuery = 'query SyntheticDrift { shop { id } }';
        if (failure === 'duplicate') functions.push({ ...required(functions[0]) });
        const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: failure === 'partial' } });
        const body = {
          data: {
            shop: { id: binding.shopId },
            shopifyFunctions: connection(functions),
            // A new store's deployments before blocking is on (spec §6.2): a real deployment ID and createdAt,
            // so they read non_blocking rather than drift, and the verifier must still refuse them.
            cartTransforms: connection(
              failure === 'missing'
                ? []
                : failure === 'non_blocking_transform'
                  ? [
                      {
                        id: 'gid://shopify/CartTransform/11',
                        createdAt: '2026-10-11T11:00:00Z',
                        functionId: required(functions[0]).id,
                        blockOnFailure: false,
                      },
                    ]
                  : [{ id: 'synthetic-deployment', functionId: required(functions[0]).id, blockOnFailure: true }],
            ),
            validations: connection(
              failure === 'missing_validation'
                ? []
                : [
                    {
                      id:
                        failure === 'non_blocking_validation'
                          ? 'gid://shopify/Validation/12'
                          : 'synthetic-validation-deployment',
                      createdAt: '2026-10-11T11:00:00Z',
                      enabled: true,
                      blockOnFailure: failure !== 'non_blocking_validation',
                      shopifyFunction: {
                        id: required(functions[1]).id,
                        handle: required(functions[1]).handle,
                        appKey: required(functions[1]).appKey,
                      },
                    },
                  ],
            ),
          },
        };
        const ownership = await createFunctionOwnershipReconciler({
          clock: () => new Date(f.ports.now()),
          transport: {
            async execute(input) {
              assert.equal(input.query, FUNCTION_OWNERSHIP_QUERY);
              assert.equal(input.operation, 'function_ownership');
              return { status: 200, body };
            },
          },
        }).read(
          {
            shopId: binding.tenantShopId,
            installationGeneration: binding.installationGeneration,
            appId: '429028933633',
            shopifyShopId: binding.shopId,
          },
          {
            appKey: f.functions.observation.appClientId,
            transformInputQuerySha256: required(f.functions.observation.transform.inputQuerySha256),
            validationInputQuerySha256: required(f.functions.observation.validation.inputQuerySha256),
          },
        );
        if (failure === 'non_blocking_transform') assert.equal(ownership.transform, 'non_blocking');
        if (failure === 'non_blocking_validation') assert.equal(ownership.validation, 'non_blocking');
        if (failure === 'missing_validation') assert.equal(ownership.validation, 'missing');
        return ownership;
      };
      const result = await collectFreshTrustedRelease(f.config, f.ports);
      assert.equal(
        result.classification,
        failure ? 'TRUSTED_RELEASE_COLLECT_STOPPED' : 'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
      );
      assert.equal(f.appends, failure ? 0 : 1);
      if (failure) await assert.rejects(readFile(join(f.config.directory, 'observations.json')), { code: 'ENOENT' });
    } finally {
      await f.close();
    }
  }
});

test('installation, app, scope or generation drift, a stale observation and a shared Function never append', async () => {
  for (const failure of [
    'installation',
    'app-id',
    'app-client',
    'missing-scope',
    'generation',
    'stale',
    'same-function',
    'function-handle',
    'function-query',
  ]) {
    const f = await fixture();
    try {
      if (failure === 'app-id' || failure === 'app-client' || failure === 'missing-scope') {
        const original = f.ports.readInstallation;
        f.ports.readInstallation = async () => {
          const value = await original();
          if (failure === 'app-id') return { ...value, appId: '454004244481' };
          if (failure === 'app-client') return { ...value, appClientId: '10e4569ab23b399437095bed15d68842' };
          return { ...value, grants: value.grants.filter((grant) => grant !== 'write_validations') };
        };
      }
      if (failure === 'function-handle') f.functions.observation.transform.handle = 'another-transform';
      if (failure === 'function-query') f.functions.observation.validation.inputQuerySha256 = 'f'.repeat(64);
      if (failure === 'installation')
        f.ports.readInstallation = async () => ({
          shop: f.binding.shop,
          shopId: f.binding.shopId,
          installationId: 'gid://shopify/AppInstallation/999',
          appId: '429028933633',
          appClientId: f.functions.observation.appClientId,
          grants: [],
        });
      if (failure === 'generation') {
        let reads = 0;
        f.ports.readTenant = async () => ({ ...f.binding, installationGeneration: ++reads > 1 ? '2' : '1' });
      }
      if (failure === 'stale') f.functions.observation.observedAt = '2026-10-11T11:59:30.000Z';
      if (failure === 'same-function')
        f.functions.observation.validation.functionId = f.functions.observation.transform.functionId;
      assert.equal(
        (await collectFreshTrustedRelease(f.config, f.ports)).classification,
        'TRUSTED_RELEASE_COLLECT_STOPPED',
        failure,
      );
      assert.equal(f.appends, 0, failure);
    } finally {
      await f.close();
    }
  }
});

test('an ambiguous append is durably stopped and a reserved phase cannot replay it', async () => {
  const f = await fixture();
  try {
    let attempts = 0;
    f.ports.append = async () => {
      attempts++;
      throw new Error('SYNTHETIC_PRIVATE_DATABASE_DETAIL');
    };
    const result = await collectFreshTrustedRelease(f.config, f.ports);
    assert.equal(result.ambiguousWrite, true);
    assert.ok(!JSON.stringify(result).includes('SYNTHETIC_PRIVATE_DATABASE_DETAIL'));
    assert.equal(
      (await collectFreshTrustedRelease(f.config, f.ports)).classification,
      'TRUSTED_RELEASE_COLLECT_NOT_RESUMABLE',
    );
    assert.equal(attempts, 1);
  } finally {
    await f.close();
  }
});

test('an invalid durable tenant binding stops before acquiring the store token', async () => {
  const f = await fixture();
  try {
    f.ports.readTenant = async () => ({ ...f.binding, externalInstallationId: 'not-an-installation' });
    assert.equal(
      (await collectFreshTrustedRelease(f.config, f.ports)).classification,
      'TRUSTED_RELEASE_COLLECT_STOPPED',
    );
    assert.equal(f.acquisitions, 0);
    assert.equal(f.appends, 0);
  } finally {
    await f.close();
  }
});

test('each settled owner intent has one UUID-bound budget and duplicate UUID or restart touches no ports', async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await collectFreshTrustedRelease(f.config, f.ports)).classification,
      'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
    );
    const budget = JSON.parse(await readFile(join(f.config.directory, 'invocation.json'), 'utf8'));
    assert.deepEqual(budget, {
      version: 'm5-owner-collector-invocation-v3',
      recordId: f.config.recordId,
      ownerOAuthPosts: 1,
      ownerAdminSelectedReads: 3,
      appendCalls: 1,
      maximumDurationMs: 300000,
      retryAuthorized: false,
    });
    let forbiddenCalls = 0;
    const forbidden = () => {
      forbiddenCalls++;
      throw new Error('RESTART_FORBIDDEN');
    };
    const noPorts = {
      now: forbidden,
      readTenant: forbidden,
      acquireToken: forbidden,
      readInstallation: forbidden,
      readFunctions: forbidden,
      append: forbidden,
    };
    assert.equal(
      (await collectFreshTrustedRelease(f.config, noPorts)).classification,
      'TRUSTED_RELEASE_COLLECT_NOT_RESUMABLE',
    );
    assert.equal(forbiddenCalls, 0);
    const recordId = '33333333-3333-4333-8333-333333333333';
    const next = { ...f.config, recordId, directory: join(f.root, recordPhaseName(recordId)) };
    assert.equal(
      (await collectFreshTrustedRelease(next, f.ports)).classification,
      'TRUSTED_RELEASE_COLLECT_APPEND_ACK',
    );
    assert.equal(f.appends, 2);
    assert.equal(
      (await collectFreshTrustedRelease(next, noPorts)).classification,
      'TRUSTED_RELEASE_COLLECT_NOT_RESUMABLE',
    );
    assert.equal(forbiddenCalls, 0);
  } finally {
    await f.close();
  }
});

test('invalid UUID or directory escape stops before ports and does not reserve a phase', async () => {
  const f = await fixture();
  try {
    let forbiddenCalls = 0;
    const forbidden = () => {
      forbiddenCalls++;
      throw new Error('INVALID_INPUT_IO_FORBIDDEN');
    };
    const ports = { now: forbidden, readTenant: forbidden };
    for (const recordId of [
      '../escape',
      '11111111-1111-4111-8111-111111111111/escape',
      '11111111-1111-4111-8111-11111111111A',
      '00000000-0000-0000-0000-000000000000',
      null,
    ]) {
      assert.equal(
        // @ts-expect-error Deliberately incomplete denied IO must not be reached for rejected input.
        (await collectFreshTrustedRelease({ ...f.config, recordId }, ports)).classification,
        'TRUSTED_RELEASE_COLLECT_STOPPED',
      );
    }
    assert.equal(
      // @ts-expect-error Deliberately incomplete denied IO must not be reached for rejected input.
      (await collectFreshTrustedRelease({ ...f.config, directory: join(f.root, 'escape') }, ports)).classification,
      'TRUSTED_RELEASE_COLLECT_STOPPED',
    );
    assert.equal(forbiddenCalls, 0);
    await assert.rejects(readFile(join(f.config.directory, 'invocation.json')), { code: 'ENOENT' });
  } finally {
    await f.close();
  }
});

test('a stale or future Function observation never appends and expiry is rechecked after the append reservation', async () => {
  for (const mode of ['stale', 'future', 'after-reservation']) {
    const f = await fixture();
    const time = f.ports.now();
    if (mode === 'stale') f.functions.observation.observedAt = new Date(time - 30001).toISOString();
    if (mode === 'future') f.functions.observation.observedAt = new Date(time + 1000).toISOString();
    // reservation-07 is the append reservation: tenant, token, installation, Functions, installation, tenant, append.
    if (mode === 'after-reservation')
      f.ports.now = () => time + (existsSync(join(f.config.directory, 'reservation-07.json')) ? 30001 : 0);
    try {
      assert.equal(
        (await collectFreshTrustedRelease(f.config, f.ports)).classification,
        'TRUSTED_RELEASE_COLLECT_STOPPED',
      );
      assert.equal(f.appends, 0);
      if (mode === 'after-reservation') assert.equal(existsSync(join(f.config.directory, 'reservation-07.json')), true);
    } finally {
      await f.close();
    }
  }
});

test('a reviewed optional grant left from an earlier version is accepted; an unreviewed extra grant stops', async () => {
  for (const [extra, expected] of [
    ['read_all_orders', 'TRUSTED_RELEASE_COLLECT_APPEND_ACK'],
    ['write_orders', 'TRUSTED_RELEASE_COLLECT_STOPPED'],
  ] as const) {
    const f = await fixture();
    try {
      const original = f.ports.readInstallation;
      f.ports.readInstallation = async () => {
        const value = await original();
        return { ...value, grants: [...value.grants, extra] };
      };
      assert.equal((await collectFreshTrustedRelease(f.config, f.ports)).classification, expected, extra);
      assert.equal(f.appends, expected === 'TRUSTED_RELEASE_COLLECT_APPEND_ACK' ? 1 : 0);
    } finally {
      await f.close();
    }
  }
});
