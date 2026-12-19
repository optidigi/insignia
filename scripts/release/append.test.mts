import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256CanonicalJson } from '../../packages/database/src/hash/canonical.ts';
import { appendTrustedRelease, qualifyReleaseAppendInput, type ReleaseAppendInput } from './append.mts';
import { currentSchemaFixture } from './current-schema-fixture.mts';
import { releaseProfile } from './profiles.mts';

function required<T>(value: T | null | undefined): T {
  assert(value != null);
  return value;
}
const now = Date.parse('2026-10-11T12:00:00.000Z');
const at = (age = 0) => new Date(now - age).toISOString();
function fixture(): ReleaseAppendInput {
  return {
    recordId: '00000000-0000-4000-8000-000000000001',
    operator: { user: 'insignia_release_append', password: 'a'.repeat(64) },
    readiness: {
      version: 'm5-admin-technical-readiness-v1',
      shop: 'insignia-rewrite-dev.myshopify.com',
      tenantShopId: 'managed-shop',
      installationGeneration: '3',
      externalInstallationId: 'gid://shopify/AppInstallation/123',
      shopId: 'gid://shopify/Shop/123',
      functions: {
        observation: {
          shopId: 'managed-shop',
          installationGeneration: '3',
          appClientId: '1443cf6d03d39edae7c101a943c5c684',
          observedAt: at(3000),
          transform: {
            functionId: 'admin-transform-object',
            handle: 'insignia-experimental-v2-transform',
            apiType: 'cart_transform',
            apiVersion: '2026-07',
            inputQuerySha256: '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
          },
          validation: {
            functionId: 'admin-validation-object',
            handle: 'insignia-experimental-v2-validation',
            apiType: 'cart_checkout_validation',
            apiVersion: '2026-07',
            inputQuerySha256: 'a0cd5d7262514c134efc8e9ce964b25b877ce56fc10d0cba6bdd1af82f2dc8c5',
          },
        },
      },
    },
  };
}
test('a fresh store observation qualifies; it is unchanged and expires 30 s after it was observed', () => {
  const input = fixture();
  const before = JSON.stringify(input);
  const result = qualifyReleaseAppendInput(input, now);
  assert.equal(JSON.stringify(input), before);
  // The record label is the profile's version; no app-wide version is observed.
  assert.equal(result.expected.appVersionRef, '1163229200385');
  assert.equal(result.record.activeAppVersionRef, '1163229200385');
  assert.equal(result.expected.sourceCommit, '9b94149272d1b62c34f44dda3bde209e80b4ae22');
  assert.equal(result.expected.schemaVersion, 1);
  assert.equal(result.observations.observedAt, at(3000));
  assert.equal(result.observations.expiresAt, at(-27000));
  assert.equal(result.record.attestation.evidenceKind, 'RELEASE_BOUND');
  assert.equal(result.record.attestation.observedAt, at(3000));
  assert.equal(result.record.attestation.expiresAt, result.observations.expiresAt);
});
test('v2 observation records the profile Function build and target modules, never an unobserved query', () => {
  const input = fixture();
  const functions = input.readiness.functions.observation;
  functions.schemaVersion = 2;
  for (const kind of ['transform', 'validation'] as const) functions[kind].inputQuerySha256 = null;
  const before = JSON.stringify(functions);
  const q = qualifyReleaseAppendInput(input, now);
  assert.equal(q.expected.schemaVersion, 2);
  assert(q.record.attestation.schemaVersion === 2);
  assert.deepEqual(q.record.attestation.targetModules, releaseProfile().functions.targetModules);
  assert.equal(q.record.attestation.targetObservedAt, at(3000));
  assert.equal(
    q.record.attestation.transform.inputQuerySha256,
    '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
  );
  assert.equal(q.observations.expiresAt, at(-27000));
  assert.equal(JSON.stringify(functions), before);
  for (const mutate of [
    (x: ReturnType<typeof fixture>) => {
      x.readiness.functions.observation.transform.functionId = '';
    },
    (x: ReturnType<typeof fixture>) => {
      x.readiness.functions.observation.validation.inputQuerySha256 = 'f'.repeat(64);
    },
    (x: ReturnType<typeof fixture>) => {
      x.readiness.functions.observation.observedAt = at(30001);
    },
    (x: ReturnType<typeof fixture>) => {
      x.readiness.functions.observation.validation.handle = 'foreign-validation';
    },
  ]) {
    const changed = structuredClone(input);
    mutate(changed);
    assert.throws(() => qualifyReleaseAppendInput(changed, now));
  }
});
test('functions renew profile binds its own Function source, wasm and validation query', () => {
  const profile = 'native-functions-renew-8fffc9de';
  const renewedQuery = '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4';
  const input = fixture();
  const functions = input.readiness.functions.observation;
  functions.schemaVersion = 2;
  functions.validation.inputQuerySha256 = renewedQuery;
  const q = qualifyReleaseAppendInput(input, now, profile);
  assert.equal(q.expected.appVersionRef, '1202733449217');
  assert.equal(q.expected.sourceCommit, '8fffc9debc2bad4914aaa22dca82d8fdf272de5d');
  assert.equal(q.expected.transform.wasmSha256, 'f5979b61ba46c9ca315324500b1bedf806949ebf8fb8979494e0bdaf68e392f6');
  assert.equal(q.expected.validation.wasmSha256, '4a3e7495245e8716b976ff3c3816c4e144114883edd317afc38fdf84b369f9ec');
  assert.equal(q.expected.validation.inputQuerySha256, renewedQuery);
  assert.equal(
    q.expected.transform.inputQuerySha256,
    '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053',
  );
  const nullQuery = structuredClone(input);
  nullQuery.readiness.functions.observation.validation.inputQuerySha256 = null;
  assert.equal(qualifyReleaseAppendInput(nullQuery, now, profile).expected.validation.inputQuerySha256, renewedQuery);
  const originalQuery = structuredClone(input);
  originalQuery.readiness.functions.observation.validation.inputQuerySha256 =
    'a0cd5d7262514c134efc8e9ce964b25b877ce56fc10d0cba6bdd1af82f2dc8c5';
  assert.throws(() => qualifyReleaseAppendInput(originalQuery, now, profile));
  // The original 9b94149 profile still requires its own query and source.
  assert.throws(() => qualifyReleaseAppendInput(input, now, 'native-cart-repair-eb386d22'));
  assert.deepEqual(
    q.record.attestation.schemaVersion === 2 && q.record.attestation.targetModules,
    releaseProfile(profile).functions.targetModules,
  );
  const original = qualifyReleaseAppendInput(fixture(), now);
  assert.equal(original.expected.sourceCommit, '9b94149272d1b62c34f44dda3bde209e80b4ae22');
  assert.equal(
    original.expected.validation.wasmSha256,
    '3193f60bbb29cdc473ce7ae73e88d1064ca7be2f03da2aade4e17ae1390366c6',
  );
});
test('cart-line v3 profile binds its own Function source, wasm and both input queries', () => {
  const profile = 'native-cart-line-v3-aa3b6166';
  const queries = {
    transform: '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac',
    validation: '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e',
  };
  const input = fixture();
  const functions = input.readiness.functions.observation;
  functions.schemaVersion = 2;
  for (const kind of ['transform', 'validation'] as const) functions[kind].inputQuerySha256 = queries[kind];
  const q = qualifyReleaseAppendInput(input, now, profile);
  assert.equal(q.expected.appVersionRef, '1202999689217');
  assert.equal(q.expected.sourceCommit, 'aa3b6166eb2b4679f27e1b7f128d914137ba8412');
  assert.equal(q.expected.transform.wasmSha256, '5c8708b578383d54f78b79534a3141515296f7b3864bce9852af0c678dbed677');
  assert.equal(q.expected.validation.wasmSha256, '6c362b36a5cf3eba77dcf9accc64bf0ae3225d77c97dd01bcc9d3e0e1ea83de4');
  assert.equal(q.expected.transform.inputQuerySha256, queries.transform);
  assert.equal(q.expected.validation.inputQuerySha256, queries.validation);
  const nullQueries = structuredClone(input);
  nullQueries.readiness.functions.observation.transform.inputQuerySha256 = null;
  nullQueries.readiness.functions.observation.validation.inputQuerySha256 = null;
  const fromRecord = qualifyReleaseAppendInput(nullQueries, now, profile).expected;
  assert.equal(fromRecord.transform.inputQuerySha256, queries.transform);
  assert.equal(fromRecord.validation.inputQuerySha256, queries.validation);
  // Pre-v3 queries are rejected for the v3 profile.
  for (const [kind, old] of [
    ['transform', '8d93a08697dd56e4aa3f857c3509e4d828a5f4195cb2e8cd878749c3e5729053'],
    ['validation', '5baff05ac4b1967bc7c9b461b7d6a8956344ddd8c9233708534e8814b34ebcc4'],
  ] as const) {
    const stale = structuredClone(input);
    stale.readiness.functions.observation[kind].inputQuerySha256 = old;
    assert.throws(() => qualifyReleaseAppendInput(stale, now, profile));
  }
  // The functions renew profile still requires its own Active version, queries and source.
  assert.throws(() => qualifyReleaseAppendInput(input, now, 'native-functions-renew-8fffc9de'));
});
test('the Staging 9 through 12 profiles admit the Staging 8 Function modules at 2026-10 under their own version only', () => {
  // Versions without a Function change: each new profile keeps the previous profile's Function source, Wasm and
  // modules.
  for (const [next, previous, version] of [
    ['staging-insignia-staging-12-4b9fb6c7', 'staging-insignia-staging-11-f6b20fe9', '1302893035521'],
    ['staging-insignia-staging-11-f6b20fe9', 'staging-insignia-staging-10-bc27d511', '1299179339777'],
    ['staging-insignia-staging-10-bc27d511', 'staging-insignia-staging-9-3b5f199e', '1296666296321'],
    ['staging-insignia-staging-9-3b5f199e', 'staging-insignia-staging-8-959c9972', '1295623684097'],
    ['prod-staging12-4b9fb6c7-20261219', 'prod-staging11-f6b20fe9-20261216', '1303231791105'],
    ['prod-staging11-f6b20fe9-20261216', 'prod-staging10-bc27d511-20261215', '1299267125249'],
    ['prod-staging10-bc27d511-20261215', 'prod-staging9-3b5f199e-20261214', '1296795500545'],
    ['prod-staging9-3b5f199e-20261214', 'prod-staging8-959c9972-20261214', '1295624372225'],
  ] as const) {
    const observed = (apiVersion: string) => {
      const input = fixture();
      const functions = input.readiness.functions.observation;
      functions.schemaVersion = 2;
      functions.transform.apiVersion = apiVersion;
      functions.validation.apiVersion = apiVersion;
      functions.appClientId = releaseProfile(next).app.appClientId;
      for (const kind of ['transform', 'validation'] as const) functions[kind].inputQuerySha256 = null;
      return input;
    };
    const q = qualifyReleaseAppendInput(observed('2026-10'), now, next);
    const p = qualifyReleaseAppendInput(observed('2026-10'), now, previous);
    assert.equal(q.expected.appVersionRef, version, next);
    assert.equal(q.record.activeAppVersionRef, version, next);
    assert.notEqual(p.expected.appVersionRef, version, previous);
    assert.deepEqual({ ...q.expected, appVersionRef: p.expected.appVersionRef }, p.expected, next);
    assert.equal(q.expected.sourceCommit, '959c997295e4a395192d77610bc30f29377b94ef', next);
    assert(q.record.attestation.schemaVersion === 2 && p.record.attestation.schemaVersion === 2);
    assert.deepEqual(q.record.attestation.targetModules, p.record.attestation.targetModules, next);
    assert.throws(() => qualifyReleaseAppendInput(observed('2026-07'), now, next), next);
  }
});
test('the production Staging 8 profile admits its Functions only at 2026-10, the current production profile only at 2026-07', () => {
  const next = 'prod-staging8-959c9972-20261214';
  const current = 'prod-staging7-b9374691-20261213';
  // A v2 store observation of the production app's two Functions at the given API versions (live Admin: null queries).
  const observed = (transform: string, validation: string, profile?: string) => {
    const input = fixture();
    const functions = input.readiness.functions.observation;
    functions.schemaVersion = 2;
    functions.transform.apiVersion = transform;
    functions.validation.apiVersion = validation;
    for (const kind of ['transform', 'validation'] as const)
      functions[kind].inputQuerySha256 = profile ? releaseProfile(profile).functions[kind].inputQuerySha256 : null;
    return input;
  };
  const q = qualifyReleaseAppendInput(observed('2026-10', '2026-10'), now, next);
  assert.equal(q.expected.appVersionRef, '1295160803329');
  assert.equal(q.record.activeAppVersionRef, '1295160803329');
  assert.equal(q.expected.sourceCommit, '959c997295e4a395192d77610bc30f29377b94ef');
  assert.equal(q.expected.transform.apiVersion, '2026-10');
  assert.equal(q.expected.validation.apiVersion, '2026-10');
  assert.equal(q.expected.transform.wasmSha256, '81b9730819d42db36de2befc5af143a037d96fef29f2f529976879dc9bd19aad');
  assert.equal(q.expected.validation.wasmSha256, '909fb140331f9f83977a5237e490dce99d2f636298d86d0f6ee43a615cfffe4c');
  assert(q.record.attestation.schemaVersion === 2);
  assert.deepEqual(
    [q.record.attestation.targetModules.transform.moduleId, q.record.attestation.targetModules.validation.moduleId],
    ['85a11ead-63e0-44c4-894d-f8e78ad4caa1', 'a3e0f5a9-ed37-4376-a448-092e3a73b470'],
  );
  // An observed query must still be the profile's.
  qualifyReleaseAppendInput(observed('2026-10', '2026-10', next), now, next);
  // Functions still at 2026-07, or only one of them moved, are not the new release.
  for (const [transform, validation] of [
    ['2026-07', '2026-07'],
    ['2026-10', '2026-07'],
    ['2026-07', '2026-10'],
  ] as const)
    assert.throws(
      () => qualifyReleaseAppendInput(observed(transform, validation), now, next),
      `${transform} ${validation}`,
    );

  // The current production profile keeps working until the switch, and only at 2026-07.
  const c = qualifyReleaseAppendInput(observed('2026-07', '2026-07'), now, current);
  assert.equal(c.expected.appVersionRef, '1293466009601');
  assert.equal(c.expected.sourceCommit, '47527babe77a8db745a7f0cb03ad9e0cea787a07');
  assert.equal(c.expected.transform.apiVersion, '2026-07');
  assert.equal(c.expected.transform.wasmSha256, '1a37de24d11693ad8e4a9a1b45d1218be757709fd914384977f8f05704490b12');
  assert(c.record.attestation.schemaVersion === 2);
  assert.deepEqual(
    [c.record.attestation.targetModules.transform.moduleId, c.record.attestation.targetModules.validation.moduleId],
    ['197e3925-ad16-4461-9e87-53f80da4d330', '3474848a-51a6-40ef-a19c-6f29082d0fcb'],
  );
  qualifyReleaseAppendInput(observed('2026-07', '2026-07', current), now, current);
  for (const [transform, validation] of [
    ['2026-10', '2026-10'],
    ['2026-10', '2026-07'],
    ['2026-07', '2026-10'],
  ] as const)
    assert.throws(
      () => qualifyReleaseAppendInput(observed(transform, validation), now, current),
      `${transform} ${validation}`,
    );
});
const invalid: Record<string, (x: ReturnType<typeof fixture>) => unknown> = {
  'app-wide active observation is not accepted': (x) =>
    Reflect.set(x, 'activeObservation', { observedAt: at(), versions: [] }),
  'module observation is not accepted': (x) => Reflect.set(x, 'moduleObservation', { modules: [] }),
  'wrong Function app': (x) => (x.readiness.functions.observation.appClientId = '0'.repeat(32)),
  'wrong Function shop': (x) => (x.readiness.functions.observation.shopId = 'other-shop'),
  'wrong Function API version': (x) => (x.readiness.functions.observation.transform.apiVersion = '2025-01'),
  'Function at 2026-10 under a profile whose build is 2026-07': (x) =>
    (x.readiness.functions.observation.validation.apiVersion = '2026-10'),
  'wrong Function API type': (x) => (x.readiness.functions.observation.validation.apiType = 'cart_transform'),
  'wrong readiness version': (x) => (x.readiness.version = 'm5-admin-technical-readiness-v0'),
  'invalid shop domain': (x) => (x.readiness.shop = 'example.com'),
  'wrong Function query': (x) => (x.readiness.functions.observation.transform.inputQuerySha256 = 'a'.repeat(64)),
  'missing Function identity': (x) => (x.readiness.functions.observation.transform.functionId = ''),
  'same Function identities': (x) =>
    (x.readiness.functions.observation.validation.functionId = x.readiness.functions.observation.transform.functionId),
  'wrong Function generation': (x) => (x.readiness.functions.observation.installationGeneration = '4'),
  'wrong operator': (x) => (x.operator.user = 'insignia_release_operator'),
  'nonhex password': (x) => (x.operator.password = 'G'.repeat(64)),
};
for (const [name, mutate] of Object.entries(invalid))
  test(name, () => {
    const input = fixture();
    mutate(input);
    assert.throws(() => qualifyReleaseAppendInput(input, now));
  });
for (const time of [undefined, 'bad', at(-1), at(30000)])
  test(`function observation rejects ${time}`, () => {
    const input = fixture();
    Reflect.set(input.readiness.functions.observation, 'observedAt', time);
    assert.throws(() => qualifyReleaseAppendInput(input, now));
  });
test('timestamp equality permits now; hash includes the observation timestamp', () => {
  const input = fixture();
  const before = qualifyReleaseAppendInput(input, now);
  input.readiness.functions.observation.observedAt = at();
  const after = qualifyReleaseAppendInput(input, now);
  assert.equal(after.observations.expiresAt, at(-30000));
  assert.notEqual(after.observations.proof, before.observations.proof);
});
test('invalid input stops before any runtime or operator construction, with zero external requests', async () => {
  const input = fixture();
  input.readiness.functions.observation.transform.handle = 'wrong';
  let calls = 0;
  const result = await appendTrustedRelease(input, {
    now: () => now,
    createDurableCore() {
      calls++;
      throw Error();
    },
    Pool: class {
      constructor() {
        calls++;
        throw Error();
      }
      async connect(): Promise<never> {
        throw Error();
      }
      async end() {}
    },
    databaseUrl: 'postgresql://invalid.invalid/never',
    sha256CanonicalJson,
  });
  assert.equal(calls, 0);
  assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
  assert.equal(result.providerRequests, 0);
  assert.equal(result.retryAuthorized, false);
  assert.equal(JSON.stringify(result).includes(input.operator.password), false);
});
function databaseBoundary(
  input: ReleaseAppendInput,
  faults: {
    generation?: string;
    role?: boolean;
    insert?: boolean;
    authority?: boolean;
    commit?: boolean;
    rollback?: boolean;
    cleanup?: boolean;
    readback?: boolean;
  } = {},
) {
  const q = qualifyReleaseAppendInput(input, now);
  const state = {
    active: true,
    shopId: 'managed-shop',
    currentGeneration: faults.generation ?? '3',
    externalInstallationId: 'gid://shopify/AppInstallation/123',
    shopifyShopId: '123',
    shopDomain: 'insignia-rewrite-dev.myshopify.com',
  };
  const operations: string[] = [];
  const client = {
    async query(sql: string) {
      operations.push(sql.startsWith('INSERT') ? 'INSERT' : sql);
      if (sql.includes('AS qualified')) return { rows: [{ qualified: faults.role !== false }] };
      if (sql.startsWith('INSERT')) {
        if (faults.insert) throw Error('private database error');
        return { rowCount: 1 };
      }
      if (sql.includes('AS authority_current')) return { rows: [{ authority_current: faults.authority !== false }] };
      if (sql === 'COMMIT' && faults.commit) throw Error('acknowledgement lost');
      if (sql === 'ROLLBACK' && faults.rollback) throw Error('rollback lost');
      return { rows: [] };
    },
    release() {
      if (faults.cleanup) throw Error('cleanup failed');
    },
  };
  const dependencies = {
    now: () => now,
    databaseUrl: 'postgresql://runtime:synthetic@invalid.invalid/test',
    sha256CanonicalJson,
    Pool: class {
      async connect() {
        return client;
      }
      async end() {}
    },
    createDurableCore() {
      return {
        tenants: {
          async getManagedInstallationState() {
            return state;
          },
        },
        trustedReleaseRecords: {
          async read() {
            return faults.readback
              ? null
              : {
                  record: q.record,
                  expectedBuild: q.expected,
                  activeVersionEvidenceSha256: q.observations.proof,
                  evidenceDigest: q.digest,
                };
          },
        },
        async close() {},
      };
    },
  };
  return { dependencies, operations };
}
test('cleanup failure cannot replace an acknowledged append with a false no-write receipt', async () => {
  const input = fixture();
  const db = databaseBoundary(input, { cleanup: true });
  const result = await appendTrustedRelease(input, db.dependencies);
  assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED');
  assert.equal(result.writeAcknowledged, true);
});
test('runtime readback must qualify the exact reserved record and canonical digest', async () => {
  const input = fixture();
  const db = databaseBoundary(input);
  const result = await appendTrustedRelease(input, db.dependencies);
  assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED');
  assert.equal(result.trustedRecord.recordId, input.recordId);
  assert.equal(result.expectedBuild.transform.functionId, input.readiness.functions.observation.transform.functionId);
  assert.equal(result.providerRequests, 0);
});
for (const faults of [{ generation: '4' }, { role: false }])
  test(`unqualified DB binding stops without append: ${JSON.stringify(faults)}`, async () => {
    const input = fixture();
    const db = databaseBoundary(input, faults);
    const result = await appendTrustedRelease(input, db.dependencies);
    assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
    assert.equal(result.writeAttempted, false);
    assert.equal(db.operations.includes('INSERT'), false);
  });
test('post-INSERT database expiry rolls back and settles no append', async () => {
  const input = fixture();
  const db = databaseBoundary(input, { authority: false });
  const result = await appendTrustedRelease(input, db.dependencies);
  assert.equal(result.writeAttempted, true);
  assert.equal(result.commitAttempted, false);
  assert.equal(result.rollbackAcknowledged, true);
  assert.equal(result.writeSettledNoAppend, true);
  assert.equal(result.ambiguousWrite, false);
  assert.equal(result.retryAuthorized, false);
});
for (const faults of [{ commit: true }, { insert: true, rollback: true }])
  test(`lost database acknowledgement remains ambiguous, never retryable: ${JSON.stringify(faults)}`, async () => {
    const input = fixture();
    const db = databaseBoundary(input, faults);
    const result = await appendTrustedRelease(input, db.dependencies);
    assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
    assert.equal(result.writeAcknowledged, false);
    assert.equal(result.ambiguousWrite, true);
    assert.equal(result.retryAuthorized, false);
    assert.equal(result.writeSettledNoAppend, false);
  });
test('unqualified readback preserves acknowledged COMMIT and forbids retry', async () => {
  const input = fixture();
  const db = databaseBoundary(input, { readback: true });
  const result = await appendTrustedRelease(input, db.dependencies);
  assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
  assert.equal(result.writeAcknowledged, true);
  assert.equal(result.commitAttempted, true);
  assert.equal(result.ambiguousWrite, false);
  assert.equal(result.retryAuthorized, false);
});
test('executable rejects malformed private envelope before runtime loading with closed, secret-free output', () => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./append.mts', import.meta.url))], {
    input: JSON.stringify({ operator: { password: 'SYNTHETIC_PRIVATE_CONTROL' } }),
    env: {},
    timeout: 5000,
    maxBuffer: 4096,
  });
  assert.equal(child.status, 1);
  assert.equal(child.stderr.toString(), '');
  const result = JSON.parse(child.stdout.toString());
  assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
  assert.equal(result.writeAttempted, false);
  assert.equal(result.ambiguousWrite, false);
  assert.equal(result.providerRequests, 0);
  assert.equal(result.retryAuthorized, false);
  assert.equal(child.stdout.toString().includes('SYNTHETIC_PRIVATE_CONTROL'), false);
});

test('isolated PG18: fresh append LOGIN commits, runtime reader qualifies, mutation and generation escapes fail', {
  skip: !process.env.M5_SCHEMA_TEST_URL,
  timeout: 90000,
}, async () => {
  // This cluster must be dedicated to controls and serialized with schema tests.
  // All installation/version/Function observations below are SYNTHETIC, never
  // native evidence or authorization to act on the similarly named real shop.
  const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const { Pool }: typeof import('pg') = require('pg');
  const { createDurableCore, sha256CanonicalJson: actualHash }: typeof import('../../packages/database/dist/index.js') =
    await import(pathToFileURL(require.resolve('@insignia/database')).href);
  assert(process.env.M5_SCHEMA_TEST_URL);
  const address = new URL(process.env.M5_SCHEMA_TEST_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(address.hostname), 'isolated loopback PG only');
  const expectedDatabase = `release_append_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: address.href });
  address.pathname = `/${expectedDatabase}`;
  const ownerConnectionString = address.href;
  const owner = new Pool({ connectionString: ownerConnectionString });
  const roles = [
    'insignia_runtime',
    'insignia_release_owner',
    'insignia_release_operator',
    'insignia_queue_enqueue',
    'insignia_queue_consume',
    'insignia_worker',
    'insignia_release_append',
  ];
  let databaseCreated = false,
    rolesAllocated = false,
    ownerCore: import('../../packages/database/dist/index.js').DurableCore | undefined;
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    assert.equal(
      (await admin.query("select current_setting('server_version_num')::int/10000 as major")).rows[0].major,
      18,
    );
    assert.equal(
      (await admin.query('select rolname from pg_roles where rolname=any($1)', [roles])).rowCount,
      0,
      'cluster roles must be unallocated; never reuse another test/runtime roles',
    );
    await admin.query(`create database ${expectedDatabase}`);
    databaseCreated = true;
    const runtimePassword = randomBytes(32).toString('hex');
    await owner.query('begin');
    await owner.query(
      "set local log_statement='none'; set local log_min_duration_statement=-1; set local log_min_duration_sample=-1; set local log_statement_sample_rate=0; set local log_min_error_statement='panic'; set local log_parameter_max_length=0; set local log_parameter_max_length_on_error=0",
    );
    await owner.query(
      `create role insignia_runtime login password '${runtimePassword}' nosuperuser nocreatedb nocreaterole noreplication nobypassrls`,
    );
    rolesAllocated = true;
    await owner.query('commit');
    const secrets = await currentSchemaFixture(ownerConnectionString);
    // Existing m5-023 genuine runtime-reader control grants these two reads.
    // The production runtime has application grants already; our new isolated
    // role starts empty. No owner/append membership or tenant write is granted.
    await owner.query('grant select on shops,installation_generations to insignia_runtime');
    assert.deepEqual(
      (
        await owner.query(`select
      has_table_privilege('insignia_runtime','shops','SELECT') and has_table_privilege('insignia_runtime','installation_generations','SELECT') as tenant_read,
      has_table_privilege('insignia_runtime','trusted_release_records','SELECT') as release_read,
      has_table_privilege('insignia_runtime','trusted_release_records','INSERT,UPDATE,DELETE,TRUNCATE') as release_write`)
      ).rows[0],
      { tenant_read: true, release_read: true, release_write: false },
    );
    const runtimeAddress = new URL(ownerConnectionString);
    runtimeAddress.username = 'insignia_runtime';
    runtimeAddress.password = runtimePassword;
    ownerCore = createDurableCore(new Pool({ connectionString: ownerConnectionString }));
    const shop = await ownerCore.transactions.run((tx) =>
      required(ownerCore).tenants.createShop(tx, {
        shopId: randomUUID(),
        shopDomain: 'insignia-rewrite-dev.myshopify.com',
        shopifyShopId: '987654321',
        externalInstallationId: 'gid://shopify/AppInstallation/987654321',
      }),
    );
    function freshInput(generation = '1') {
      const input = fixture();
      const observedAt = new Date().toISOString();
      input.recordId = randomUUID();
      input.operator.password = secrets.releasePassword;
      Object.assign(input.readiness, {
        tenantShopId: shop.shopId,
        installationGeneration: generation,
        shopId: 'gid://shopify/Shop/987654321',
        externalInstallationId: 'gid://shopify/AppInstallation/987654321',
      });
      Object.assign(input.readiness.functions.observation, {
        shopId: shop.shopId,
        installationGeneration: generation,
        observedAt,
      });
      return input;
    }
    const dependencies = { Pool, createDurableCore, sha256CanonicalJson: actualHash, databaseUrl: runtimeAddress.href };
    const input = freshInput();
    const result = await appendTrustedRelease(input, dependencies);
    assert.equal(
      result.classification,
      'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED',
      'actual restricted runtime must qualify its own append',
    );
    assert.equal(result.trustedRecord.recordId, input.recordId);
    assert.equal(result.evidenceDigest, actualHash(qualifyReleaseAppendInput(input, Date.now()).digestInput));
    const append = new Pool({ connectionString: secrets.releaseUrl });
    try {
      assert.equal((await append.query('select current_user as role')).rows[0].role, 'insignia_release_append');
      for (const sql of [
        'update trusted_release_records set record_id=record_id',
        'delete from trusted_release_records',
        'truncate trusted_release_records',
      ])
        await assert.rejects(append.query(sql), { code: '42501' });
    } finally {
      await append.end();
    }
    const wrong = await appendTrustedRelease(freshInput('2'), dependencies);
    assert.equal(wrong.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
    assert.equal(wrong.writeAttempted, false);
    assert.equal(
      await ownerCore.transactions.run((tx) =>
        required(ownerCore).tenants.startInstallation(tx, shop.shopId, 'gid://shopify/AppInstallation/987654322'),
      ),
      '2',
    );
    const stale = await appendTrustedRelease(freshInput('1'), dependencies);
    assert.equal(stale.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
    assert.equal(stale.writeAttempted, false);
    assert.equal((await owner.query('select count(*)::int as n from trusted_release_records')).rows[0].n, 1);
  } catch (error) {
    failure = error;
  } finally {
    for (const close of [
      async () => {
        await ownerCore?.close();
      },
      () => owner.end(),
      async () => {
        if (databaseCreated) await admin.query(`drop database ${expectedDatabase}`);
      },
      async () => {
        if (rolesAllocated) for (const role of [...roles].reverse()) await admin.query(`drop role if exists ${role}`);
      },
      () => admin.end(),
    ]) {
      try {
        await close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
  }
  if (failure) {
    if (cleanupFailures.length)
      throw new AggregateError([failure, ...cleanupFailures], 'isolated append control and cleanup failed', {
        cause: failure,
      });
    throw failure;
  }
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, 'isolated append control cleanup failed');
});
