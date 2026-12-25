import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { sha256CanonicalJson } from '../../packages/database/src/hash/canonical.ts';
import { appendTrustedRelease, qualifyReleaseAppendInput, type ReleaseAppendInput } from './append.mts';
import { currentSchemaFixture } from './current-schema-fixture.mts';
import { PRODUCTION, PRODUCTION_FUNCTIONS } from './profile-fixture.mts';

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
          appClientId: PRODUCTION.app.appClientId,
          observedAt: at(3000),
          transform: {
            functionId: 'admin-transform-object',
            handle: 'insignia-experimental-v2-transform',
            apiType: 'cart_transform',
            apiVersion: PRODUCTION_FUNCTIONS.apiVersion,
            inputQuerySha256: PRODUCTION_FUNCTIONS.transform.inputQuerySha256,
          },
          validation: {
            functionId: 'admin-validation-object',
            handle: 'insignia-experimental-v2-validation',
            apiType: 'cart_checkout_validation',
            apiVersion: PRODUCTION_FUNCTIONS.apiVersion,
            inputQuerySha256: PRODUCTION_FUNCTIONS.validation.inputQuerySha256,
          },
        },
      },
    },
  };
}
test('a fresh store observation qualifies; it is unchanged and expires 30 s after it was observed', () => {
  const input = fixture();
  const before = JSON.stringify(input);
  const result = qualifyReleaseAppendInput(input, now, PRODUCTION.name);
  assert.equal(JSON.stringify(input), before);
  // The record label is the profile's version; no app-wide version is observed.
  assert.equal(result.expected.appVersionRef, PRODUCTION.activeVersionRef);
  assert.equal(result.record.activeAppVersionRef, PRODUCTION.activeVersionRef);
  assert.equal(result.expected.sourceCommit, PRODUCTION.functions.sourceCommit);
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
  const q = qualifyReleaseAppendInput(input, now, PRODUCTION.name);
  assert.equal(q.expected.schemaVersion, 2);
  assert(q.record.attestation.schemaVersion === 2);
  assert.deepEqual(q.record.attestation.targetModules, PRODUCTION_FUNCTIONS.targetModules);
  assert.equal(q.record.attestation.targetObservedAt, at(3000));
  assert.equal(q.record.attestation.transform.inputQuerySha256, PRODUCTION_FUNCTIONS.transform.inputQuerySha256);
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
    assert.throws(() => qualifyReleaseAppendInput(changed, now, PRODUCTION.name));
  }
});
const invalid: Record<string, (x: ReturnType<typeof fixture>) => unknown> = {
  'app-wide active observation is not accepted': (x) =>
    Reflect.set(x, 'activeObservation', { observedAt: at(), versions: [] }),
  'module observation is not accepted': (x) => Reflect.set(x, 'moduleObservation', { modules: [] }),
  'wrong Function app': (x) => (x.readiness.functions.observation.appClientId = '0'.repeat(32)),
  'wrong Function shop': (x) => (x.readiness.functions.observation.shopId = 'other-shop'),
  'wrong Function API version': (x) => (x.readiness.functions.observation.transform.apiVersion = '2025-01'),
  'one Function still at another accepted API version': (x) =>
    (x.readiness.functions.observation.validation.apiVersion = '2026-07'),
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
    assert.throws(() => qualifyReleaseAppendInput(input, now, PRODUCTION.name));
  });
for (const time of [undefined, 'bad', at(-1), at(30000)])
  test(`function observation rejects ${time}`, () => {
    const input = fixture();
    Reflect.set(input.readiness.functions.observation, 'observedAt', time);
    assert.throws(() => qualifyReleaseAppendInput(input, now, PRODUCTION.name));
  });
test('timestamp equality permits now; hash includes the observation timestamp', () => {
  const input = fixture();
  const before = qualifyReleaseAppendInput(input, now, PRODUCTION.name);
  input.readiness.functions.observation.observedAt = at();
  const after = qualifyReleaseAppendInput(input, now, PRODUCTION.name);
  assert.equal(after.observations.expiresAt, at(-30000));
  assert.notEqual(after.observations.proof, before.observations.proof);
});
test('invalid input stops before any runtime or operator construction, with zero external requests', async () => {
  const input = fixture();
  input.readiness.functions.observation.transform.handle = 'wrong';
  let calls = 0;
  const result = await appendTrustedRelease(input, {
    now: () => now,
    profileName: PRODUCTION.name,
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
  const q = qualifyReleaseAppendInput(input, now, PRODUCTION.name);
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
    profileName: PRODUCTION.name,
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
    const dependencies = {
      Pool,
      createDurableCore,
      sha256CanonicalJson: actualHash,
      databaseUrl: runtimeAddress.href,
      profileName: PRODUCTION.name,
    };
    const input = freshInput();
    const result = await appendTrustedRelease(input, dependencies);
    assert.equal(
      result.classification,
      'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED',
      'actual restricted runtime must qualify its own append',
    );
    assert.equal(result.trustedRecord.recordId, input.recordId);
    assert.equal(
      result.evidenceDigest,
      actualHash(qualifyReleaseAppendInput(input, Date.now(), PRODUCTION.name).digestInput),
    );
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
