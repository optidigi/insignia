/** Private operator stdin only, in the reviewed runtime image. Host must durably
 * reserve recordId + input digest before invocation. This is not a web endpoint:
 * caller JSON does not authenticate native receipts. No provider calls or retry.
 * Historical m5-023 operator stays immutable. The record binds one store's own
 * observation (installation, scopes, owned Functions) to the selected profile; it does
 * not observe which app version is Active app-wide (spec §8.4). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PoolConfig } from 'pg';
import type {
  ExpectedFunctionBuild,
  FunctionTargetModule,
  TrustedReleaseRecord,
} from '../../packages/application/dist/index.js';
import type { DurableCore } from '../../packages/database/dist/index.js';
import { functionApiVersion, releaseProfile } from './profiles.mts';
import { SHOP_DOMAIN } from './tenant-binding.mts';

type Kind = 'transform' | 'validation';
type FunctionObservation = {
  functionId: string;
  handle: string;
  apiType: string;
  apiVersion: string;
  inputQuerySha256: string | null;
};
export interface ReleaseAppendInput {
  recordId: string;
  operator: { user: string; password: string };
  readiness: {
    version: string;
    shop: string;
    tenantShopId: string;
    installationGeneration: string;
    externalInstallationId: string;
    shopId: string;
    functions: {
      observation: {
        schemaVersion?: number;
        shopId: string;
        installationGeneration: string;
        appClientId: string;
        observedAt: string;
        transform: FunctionObservation;
        validation: FunctionObservation;
      };
    };
  };
}
function object(value: unknown): asserts value is Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
}
function text(value: unknown): asserts value is string {
  assert(typeof value === 'string');
}
function shape(value: unknown): asserts value is ReleaseAppendInput {
  object(value);
  text(value.recordId);
  object(value.operator);
  text(value.operator.user);
  text(value.operator.password);
  object(value.readiness);
  for (const key of ['version', 'shop', 'tenantShopId', 'installationGeneration', 'externalInstallationId', 'shopId'])
    text(value.readiness[key]);
  object(value.readiness.functions);
  object(value.readiness.functions.observation);
  const observation = value.readiness.functions.observation;
  assert(observation.schemaVersion === undefined || typeof observation.schemaVersion === 'number');
  for (const key of ['shopId', 'installationGeneration', 'appClientId', 'observedAt']) text(observation[key]);
  for (const kind of ['transform', 'validation']) {
    const observed = observation[kind];
    object(observed);
    for (const key of ['functionId', 'handle', 'apiType', 'apiVersion']) text(observed[key]);
    assert(observed.inputQuerySha256 === null || typeof observed.inputQuerySha256 === 'string');
  }
}
interface AppendClient {
  query(sql: string, values?: unknown[]): Promise<{ rows?: Record<string, unknown>[]; rowCount?: number | null }>;
  release(destroy?: boolean): void;
}
interface AppendPool {
  connect(): Promise<AppendClient>;
  end(): Promise<void>;
}
type AppendRuntime = {
  tenants: Pick<DurableCore['tenants'], 'getManagedInstallationState'>;
  trustedReleaseRecords: Pick<DurableCore['trustedReleaseRecords'], 'read'>;
  close(): Promise<void>;
};
export interface AppendDependencies<P extends AppendPool> {
  Pool: new (config: PoolConfig) => P;
  createDurableCore(pool: P): AppendRuntime;
  sha256CanonicalJson(input: unknown): string;
  databaseUrl: string;
  now?(): number;
  profileName?: string;
}

const functionIdentity = {
  transform: {
    handle: 'insignia-experimental-v2-transform',
    apiType: 'cart_transform',
  },
  validation: {
    handle: 'insignia-experimental-v2-validation',
    apiType: 'cart_checkout_validation',
  },
} as const;
function keys(value: object, expected: readonly string[]) {
  assert.ok(value && Object.getPrototypeOf(value) === Object.prototype);
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Same JSON semantics as packages/database/src/hash/canonical.ts; runtime checks
// the final digest against that package's implementation before any append.
function canonical(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value));
    return JSON.stringify(value);
  }
  assert.ok(value && typeof value === 'object' && !ancestors.has(value));
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < value.length; i++) {
        assert.ok(Object.hasOwn(value, i));
        items.push(canonical(value[i], ancestors));
      }
      return `[${items.join(',')}]`;
    }
    assert.ok(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
    const names = Object.keys(value).sort();
    assert.equal(Reflect.ownKeys(value).length, names.length);
    return `{${names.map((k) => `${JSON.stringify(k)}:${canonical(Reflect.get(value, k), ancestors)}`).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}
export const canonicalHash = (value: unknown) => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
function time(value: string, now: number, fresh = true) {
  assert.equal(typeof value, 'string');
  const ms = Date.parse(value);
  assert.ok(Number.isFinite(ms) && ms <= now && (!fresh || now - ms < 30_000));
  return ms;
}

/** Pure, zero IO. The store's Function observation time determines expiry (30 s).
 * Operator-owned native receipts must be supplied through the private host path. */
export function qualifyReleaseAppendInput(input: unknown, now: number, profileName?: string) {
  shape(input);
  const profile = releaseProfile(profileName);
  const APP = profile.app.appClientId;
  const VERSION = profile.versionId;
  // The selected profile names the Function artifacts its version runs, and the API version they were built at.
  const apiVersion = functionApiVersion(profile.functions);
  const artifacts = {
    transform: { ...functionIdentity.transform, apiVersion, ...profile.functions.transform },
    validation: { ...functionIdentity.validation, apiVersion, ...profile.functions.validation },
  };
  assert.ok(Number.isFinite(now));
  keys(input, ['recordId', 'operator', 'readiness']);
  assert.match(input.recordId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  keys(input.operator, ['user', 'password']);
  assert.equal(input.operator.user, 'insignia_release_append');
  assert.match(input.operator.password, /^[0-9a-f]{64}$/);
  const readiness = input.readiness;
  assert.equal(readiness.version, 'm5-admin-technical-readiness-v1');
  assert.match(readiness.shop, SHOP_DOMAIN);
  assert.match(readiness.tenantShopId, /^[A-Za-z0-9_-]{1,128}$/);
  assert.match(readiness.installationGeneration, /^[1-9][0-9]*$/);
  assert.match(readiness.shopId, /^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/);
  assert.equal(typeof readiness.externalInstallationId, 'string');
  assert.ok(readiness.externalInstallationId.length > 0);
  const functions = readiness.functions.observation;
  const modern = functions?.schemaVersion === 2;
  keys(functions, [
    ...(modern ? ['schemaVersion'] : []),
    'shopId',
    'installationGeneration',
    'appClientId',
    'observedAt',
    'transform',
    'validation',
  ]);
  assert.equal(functions.shopId, readiness.tenantShopId);
  assert.equal(functions.installationGeneration, readiness.installationGeneration);
  assert.equal(functions.appClientId, APP);
  const functionObservedMs = time(functions.observedAt, now);
  const scope = {
    shopId: readiness.tenantShopId,
    installationGeneration: readiness.installationGeneration,
    appClientId: APP,
  };
  const expectedBase = {
    ...scope,
    appVersionRef: VERSION,
    devPreviewRef: null,
    // Function artifact source for this profile, not the config runtime commit.
    sourceCommit: profile.functions.sourceCommit,
    transform: { ...artifacts.transform, functionId: functions.transform.functionId },
    validation: { ...artifacts.validation, functionId: functions.validation.functionId },
  };
  for (const kind of ['transform', 'validation'] as const) {
    const f = functions[kind];
    keys(f, ['functionId', 'handle', 'apiType', 'apiVersion', 'inputQuerySha256']);
    assert.equal(typeof f.functionId, 'string');
    assert.ok(f.functionId.length > 0 && f.functionId.length <= 256);
    // CLI registration IDs are not Admin Function identity authority.
    assert.ok(!['c56038d4-146a-405e-b47d-a055249eeeb3', '552059da-2dc1-47f8-8fc0-14a5ccb6f665'].includes(f.functionId));
    for (const k of ['handle', 'apiType', 'apiVersion'] as const) assert.equal(f[k], artifacts[kind][k]);
    // Live Admin returns no input query for owned Functions (observation v2 records null);
    // an observed query must still be the profile's.
    if (!modern || f.inputQuerySha256 !== null) assert.equal(f.inputQuerySha256, artifacts[kind].inputQuerySha256);
  }
  const targetModules: Record<Kind, FunctionTargetModule> = profile.functions.targetModules;
  const expected: ExpectedFunctionBuild = modern
    ? { ...expectedBase, schemaVersion: 2, targetModules }
    : { ...expectedBase, schemaVersion: 1 };
  assert.notEqual(functions.transform.functionId, functions.validation.functionId);
  const observations = {
    observedAt: functions.observedAt,
    observedMs: functionObservedMs,
    functionObservedAt: functions.observedAt,
    functionObservedMs,
    expiresAt: new Date(functionObservedMs + 30_000).toISOString(),
    functionObservationEvidenceSha256: hash(functions),
    proof: hash({ version: 'm5-runtime-release-observations-v2', functionObservation: functions }),
  };
  // Same record shape and evidence label as before; `appVersionRef` is the profile's version label.
  const attestation: TrustedReleaseRecord['attestation'] =
    expected.schemaVersion === 2
      ? {
          ...expected,
          appVersionRef: VERSION,
          devPreviewRef: null,
          evidenceKind: 'RELEASE_BOUND',
          targetObservedAt: functions.observedAt,
          observedAt: functions.observedAt,
          expiresAt: observations.expiresAt,
        }
      : {
          ...expected,
          appVersionRef: VERSION,
          devPreviewRef: null,
          evidenceKind: 'RELEASE_BOUND',
          observedAt: functions.observedAt,
          expiresAt: observations.expiresAt,
        };
  const record: TrustedReleaseRecord = {
    version: 'm5-trusted-release-v1',
    recordId: input.recordId,
    activeAppVersionRef: VERSION,
    attestation,
  };
  const digestInput = {
    trustedRecord: record,
    expectedBuild: expected,
    activeVersionObservedAt: observations.observedAt,
    activeVersionEvidenceSha256: observations.proof,
  };
  return { scope, expected, record, observations, digestInput, digest: canonicalHash(digestInput) };
}

/** Database boundary; injected IO exists for local settlement controls only.
 * Executable below supplies fixed official runtime dependencies, never caller IO. */
export async function appendTrustedRelease<P extends AppendPool>(
  input: unknown,
  { Pool, createDurableCore, sha256CanonicalJson, databaseUrl, now = Date.now, profileName }: AppendDependencies<P>,
) {
  let recordId: string | null = null;
  let writeAttempted = false,
    writeAcknowledged = false;
  let runtime: AppendRuntime | undefined, operator: P | undefined, client: AppendClient | undefined;
  let transactionOpened = false,
    commitAttempted = false,
    rollbackAcknowledged = false;
  try {
    const q = qualifyReleaseAppendInput(input, now(), profileName);
    shape(input);
    const VERSION = q.record.activeAppVersionRef;
    recordId = input.recordId;
    const { scope, expected, record, observations, digest } = q;
    assert.equal(sha256CanonicalJson(q.digestInput), digest);
    const deadline = Date.parse(observations.expiresAt);
    function remainingAuthority() {
      const value = now();
      assert.ok(value >= observations.observedMs && value >= observations.functionObservedMs && value < deadline);
      return deadline - value;
    }
    remainingAuthority();
    runtime = createDurableCore(new Pool({ connectionString: databaseUrl }));
    const state = await runtime.tenants.getManagedInstallationState(input.readiness.shop);
    assert.ok(state?.active);
    assert.equal(state.shopId, scope.shopId);
    assert.equal(state.currentGeneration, scope.installationGeneration);
    assert.equal(state.externalInstallationId, input.readiness.externalInstallationId);
    assert.equal(`gid://shopify/Shop/${state.shopifyShopId}`, input.readiness.shopId);
    const address = new URL(databaseUrl);
    address.username = input.operator.user;
    address.password = input.operator.password;
    const budget = remainingAuthority();
    operator = new Pool({
      connectionString: address.href,
      connectionTimeoutMillis: budget,
      query_timeout: budget,
      options: `-c statement_timeout=${budget}ms -c lock_timeout=${budget}ms`,
    });
    client = await operator.connect();
    remainingAuthority();
    const identity = await client.query(`SELECT current_user = 'insignia_release_append'
      AND pg_has_role(current_user,'insignia_release_operator','MEMBER')
      AND NOT pg_has_role(current_user,'insignia_release_owner','MEMBER')
      AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname='insignia_release_operator' AND NOT rolcanlogin)
      AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolcanlogin
        AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS qualified`);
    assert.equal(identity.rows?.[0]?.qualified, true);
    remainingAuthority();
    await client.query('BEGIN');
    transactionOpened = true;
    const writeBudget = remainingAuthority();
    await client.query(`SET LOCAL statement_timeout = '${writeBudget}ms'; SET LOCAL lock_timeout = '${writeBudget}ms'`);
    remainingAuthority();
    writeAttempted = true;
    const inserted = await client.query(
      `INSERT INTO trusted_release_records(record_id,shop_id,installation_generation,app_client_id,active_app_version_ref,expected_build,trusted_record,active_version_observed_at,active_version_evidence_sha256,evidence_digest)
      SELECT $1,$2,$3::bigint,$4,$5,$6::jsonb,$7::jsonb,$8::timestamptz,$9,$10
      WHERE clock_timestamp() >= $8::timestamptz AND clock_timestamp() >= $11::timestamptz AND clock_timestamp() < $12::timestamptz`,
      [
        recordId,
        scope.shopId,
        scope.installationGeneration,
        scope.appClientId,
        VERSION,
        expected,
        record,
        observations.observedAt,
        observations.proof,
        digest,
        observations.functionObservedAt,
        observations.expiresAt,
      ],
    );
    assert.equal(inserted.rowCount, 1);
    // INSERT may wait on FK/trigger after its SELECT. Expired authority rolls back.
    const current = await client.query(
      `SELECT clock_timestamp() >= $1::timestamptz AND clock_timestamp() >= $2::timestamptz
      AND clock_timestamp() < $3::timestamptz AS authority_current`,
      [observations.observedAt, observations.functionObservedAt, observations.expiresAt],
    );
    assert.equal(current.rows?.[0]?.authority_current, true);
    remainingAuthority();
    commitAttempted = true;
    await client.query('COMMIT');
    transactionOpened = false;
    writeAcknowledged = true;
    const qualified = await runtime.trustedReleaseRecords.read({
      scope,
      expectedActiveAppVersionRef: VERSION,
      now: new Date(now()),
    });
    assert(qualified);
    assert.equal(qualified.record.recordId, recordId);
    assert.equal(qualified.evidenceDigest, digest);
    return {
      classification: 'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED' as const,
      recordId,
      writeAttempted,
      writeAcknowledged,
      providerRequests: 0,
      observedAt: observations.observedAt,
      functionObservedAt: observations.functionObservedAt,
      authorityExpiresAt: observations.expiresAt,
      activeVersionEvidenceSha256: observations.proof,
      functionObservationEvidenceSha256: observations.functionObservationEvidenceSha256,
      evidenceDigest: digest,
      expectedBuild: expected,
      trustedRecord: record,
    };
  } catch {
    if (transactionOpened && client) {
      try {
        await client.query('ROLLBACK');
        rollbackAcknowledged = true;
      } catch {
        rollbackAcknowledged = false;
      }
    }
    return {
      classification: 'TRUSTED_RELEASE_APPEND_STOPPED' as const,
      recordId,
      writeAttempted,
      writeAcknowledged,
      commitAttempted,
      rollbackAcknowledged,
      writeSettledNoAppend: writeAttempted && !commitAttempted && rollbackAcknowledged,
      ambiguousWrite: !writeAcknowledged && (commitAttempted || (writeAttempted && !rollbackAcknowledged)),
      retryAuthorized: false,
      providerRequests: 0,
      secretValuesLogged: false,
    };
  } finally {
    // Cleanup must never overwrite settled COMMIT/ROLLBACK facts. The host owns
    // the process deadline; each remaining close is attempted without logging.
    try {
      client?.release(true);
    } catch {
      /* Preserve settlement. */
    }
    try {
      await operator?.end();
    } catch {
      /* Preserve settlement. */
    }
    try {
      await runtime?.close();
    } catch {
      /* Preserve settlement. */
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const bytes: unknown = chunk;
      assert(Buffer.isBuffer(bytes));
      size += bytes.length;
      assert.ok(size <= 256_000);
      chunks.push(bytes);
    }
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    // Reject malformed authority before loading runtime/database dependencies.
    qualifyReleaseAppendInput(input, Date.now());
    // Host fixes cwd to /srv/insignia/web in the reviewed image (apps/web for
    // local qualification). The portable image has no repository apps/ tree.
    const require = createRequire(new URL('package.json', pathToFileURL(`${process.cwd()}/`)));
    const { Pool }: typeof import('pg') = require('pg');
    const { createDurableCore, sha256CanonicalJson }: typeof import('../../packages/database/dist/index.js') =
      await import(pathToFileURL(require.resolve('@insignia/database')).href);
    assert(process.env.DATABASE_URL);
    const result = await appendTrustedRelease(input, {
      Pool,
      createDurableCore,
      sha256CanonicalJson,
      databaseUrl: process.env.DATABASE_URL,
    });
    console.log(JSON.stringify(result));
    if (result.classification !== 'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED') process.exitCode = 1;
  } catch {
    console.log(
      JSON.stringify({
        classification: 'TRUSTED_RELEASE_APPEND_STOPPED',
        recordId: null,
        writeAttempted: false,
        writeAcknowledged: false,
        commitAttempted: false,
        rollbackAcknowledged: false,
        writeSettledNoAppend: false,
        ambiguousWrite: false,
        retryAuthorized: false,
        providerRequests: 0,
        secretValuesLogged: false,
      }),
    );
    process.exitCode = 1;
  }
}
