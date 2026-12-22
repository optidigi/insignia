/** Private owner workflow only. Native entry fixes all IO; injectable ports are
 * for offline boundary controls. This does not grant online staff authority. */
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { qualifyReleaseAppendInput } from './append.mts';
import { releaseProfile } from './profiles.mts';
import { SHOP_DOMAIN } from './tenant-binding.mts';

type Profile = ReturnType<typeof releaseProfile>;
export type CollectorBinding = {
  shop: string;
  tenantShopId: string;
  installationGeneration: string;
  shopId: string;
  externalInstallationId: string;
  authorizationGeneration: string;
  authorizationEpoch: number;
};
export interface CollectorPorts {
  now(): number;
  readTenant(): Promise<unknown>;
  acquireToken(): Promise<unknown>;
  readInstallation(token: string): Promise<unknown>;
  readFunctions(token: string, binding: CollectorBinding): Promise<unknown>;
  append(input: unknown): Promise<unknown>;
}
function text(value: unknown): string {
  assert(typeof value === 'string');
  return value;
}
function array(value: unknown): asserts value is unknown[] {
  assert(Array.isArray(value));
}
function keysResult(value: unknown): asserts value is Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value));
}

/** Grants a store may hold or lack without failing verification: none of the app's features depend on them. */
// read_product_listings: requested as optional until the app stopped asking for it; stores that granted it keep it.
// read_all_orders: a store keeps verifying until its staff accepts the newly required scope.
// unauthenticated_read_product_listings (#962, required from app version 10): the same, so stores keep
// verifying until their staff accept it. Without it the buyer path keeps the shop-wide Admin stock check.
// read_markets: required until app version 16; no query uses it any more. Stores that granted it still verify.
export const OPTIONAL_GRANTS: readonly string[] = [
  'read_markets',
  'read_product_listings',
  'read_all_orders',
  'unauthenticated_read_product_listings',
];
const bindingFields = [
  'shop',
  'tenantShopId',
  'installationGeneration',
  'shopId',
  'externalInstallationId',
  'authorizationGeneration',
  'authorizationEpoch',
];
/** Fresh owner records use canonical UUIDv4, never a caller path. */
export function recordPhaseName(recordId: string) {
  assert.match(recordId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return `m5-trusted-release-collector-native-run-20261011-${recordId}`;
}
function keys(value: unknown, fields: readonly string[]): asserts value is Record<string, unknown> {
  assert.ok(value && Object.getPrototypeOf(value) === Object.prototype);
  assert.deepEqual(Object.keys(value).sort(), [...fields].sort());
}
function binding(value: unknown): CollectorBinding {
  keys(value, bindingFields);
  for (const key of bindingFields) if (key !== 'authorizationEpoch') text(value[key]);
  assert(typeof value.authorizationEpoch === 'number');
  assert.match(text(value.shop), SHOP_DOMAIN);
  assert.match(text(value.tenantShopId), /^[A-Za-z0-9_-]{1,128}$/);
  assert.match(text(value.installationGeneration), /^[1-9][0-9]*$/);
  assert.match(text(value.shopId), /^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/);
  assert.match(text(value.externalInstallationId), /^gid:\/\/shopify\/AppInstallation\/[1-9][0-9]*$/);
  assert.match(text(value.authorizationGeneration), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(Number.isSafeInteger(value.authorizationEpoch) && value.authorizationEpoch >= 0);
  return {
    shop: text(value.shop),
    tenantShopId: text(value.tenantShopId),
    installationGeneration: text(value.installationGeneration),
    shopId: text(value.shopId),
    externalInstallationId: text(value.externalInstallationId),
    authorizationGeneration: text(value.authorizationGeneration),
    authorizationEpoch: value.authorizationEpoch,
  };
}
function installation(value: unknown, expected: CollectorBinding, profile: Profile) {
  const GRANTS = profile.grants;
  keys(value, ['shop', 'shopId', 'installationId', 'appId', 'appClientId', 'grants']);
  assert.equal(value.shop, expected.shop);
  assert.equal(value.shopId, expected.shopId);
  assert.equal(value.installationId, expected.externalInstallationId);
  assert.equal(value.appId, profile.app.appId);
  assert.equal(value.appClientId, profile.app.appClientId);
  array(value.grants);
  // Every required grant, nothing beyond the reviewed set; an optional grant may be absent
  // (a store installed after it became optional never granted it) or present beyond the profile
  // (Shopify keeps read_all_orders on stores that granted it before a version stopped requiring it).
  const granted = new Set(value.grants);
  assert.equal(granted.size, value.grants.length);
  for (const grant of GRANTS) assert.ok(granted.has(grant) || OPTIONAL_GRANTS.includes(grant));
  for (const grant of granted) assert.ok(GRANTS.includes(text(grant)) || OPTIONAL_GRANTS.includes(text(grant)));
}
async function persist(directory: string, name: string, value: unknown) {
  const file = await open(join(directory, name), 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
const reply = (
  classification: string,
  appendAttempted = false,
  appendAcknowledged = false,
  ambiguousWrite = false,
) => ({
  version: 'm5-owner-trusted-release-collector-v3',
  classification,
  appendAttempted,
  appendAcknowledged,
  ambiguousWrite,
  retryAuthorized: false,
  signingAttempted: false,
  staffAuthorityGranted: false,
  deployedWasmServerDigest: 'UNAVAILABLE_NOT_ASSERTED',
});

export async function collectFreshTrustedRelease(config: unknown, ports: CollectorPorts, profileName: string) {
  const profile = releaseProfile(profileName);
  let directory: string | undefined;
  let phaseOwned = false,
    attempted = false,
    acknowledged = false,
    uncertain = false,
    ordinal = 0,
    accessToken: unknown;
  try {
    keys(config, ['directory', 'recordId', 'operator']);
    assert(typeof config.directory === 'string' && typeof config.recordId === 'string');
    keys(config.operator, ['user', 'password']);
    assert(typeof config.operator.user === 'string' && typeof config.operator.password === 'string');
    directory = config.directory;
    const phaseDirectory = directory;
    assert.ok(isAbsolute(directory));
    assert.equal(basename(directory), recordPhaseName(config.recordId));
    const parent = await lstat(dirname(directory));
    assert.ok(
      parent.isDirectory() &&
        !parent.isSymbolicLink() &&
        parent.uid === process.getuid?.() &&
        (parent.mode & 0o777) === 0o700,
    );
    assert.equal(await realpath(dirname(directory)), dirname(directory));
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')
        return reply('TRUSTED_RELEASE_COLLECT_NOT_RESUMABLE');
      throw error;
    }
    phaseOwned = true;
    const parentHandle = await open(dirname(directory), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await parentHandle.sync();
    } finally {
      await parentHandle.close();
    }
    await persist(directory, 'invocation.json', {
      version: 'm5-owner-collector-invocation-v3',
      recordId: config.recordId,
      ownerOAuthPosts: 1,
      ownerAdminSelectedReads: 3,
      appendCalls: 1,
      maximumDurationMs: 300000,
      retryAuthorized: false,
    });
    const startedAt = ports.now();
    assert.ok(Number.isFinite(startedAt));
    const live = () => {
      const now = ports.now();
      assert.ok(Number.isFinite(now) && now >= startedAt && now - startedAt < 300000);
      return now;
    };
    const reserve = async (operation: string, extra: Record<string, unknown> = {}) => {
      live();
      const receipt = {
        version: 'm5-owner-collector-reservation-v3',
        ordinal: ++ordinal,
        operation,
        reservedAt: new Date(ports.now()).toISOString(),
        ...extra,
      };
      await persist(phaseDirectory, `reservation-${String(ordinal).padStart(2, '0')}.json`, receipt);
      return { durable: true as const };
    };
    async function operation<T>(name: string, action: () => Promise<T>): Promise<T> {
      assert.equal((await reserve(name)).durable, true);
      const result = await action();
      live();
      return result;
    }
    const before = binding(await operation('READ_DURABLE_TENANT_OPEN', ports.readTenant));
    accessToken = await operation('CLIENT_CREDENTIALS_ONCE', ports.acquireToken);
    assert.ok(typeof accessToken === 'string' && /^[^\s]{1,4096}$/.test(accessToken));
    installation(
      await operation('READ_NATIVE_INSTALLATION_OPEN', () => ports.readInstallation(text(accessToken))),
      before,
      profile,
    );
    const functions = await operation('READ_ORIGINAL_FUNCTION_OWNERSHIP', () =>
      ports.readFunctions(text(accessToken), before),
    );
    keys(functions, ['transform', 'validation', 'runtimeIdentity', 'readiness', 'observation']);
    assert.equal(functions.transform, 'present');
    assert.equal(functions.validation, 'present');
    assert.equal(functions.runtimeIdentity, 'unverifiable');
    assert.equal(functions.readiness, 'unknown');
    assert.ok(functions.observation);
    installation(
      await operation('READ_NATIVE_INSTALLATION_CLOSE', () => ports.readInstallation(text(accessToken))),
      before,
      profile,
    );
    assert.deepEqual(
      binding(await operation('READ_DURABLE_TENANT_CLOSE', ports.readTenant)),
      before,
      'Durable tenant changed during collection',
    );
    const input = {
      recordId: config.recordId,
      operator: config.operator,
      readiness: {
        version: 'm5-admin-technical-readiness-v1',
        shop: before.shop,
        tenantShopId: before.tenantShopId,
        installationGeneration: before.installationGeneration,
        shopId: before.shopId,
        externalInstallationId: before.externalInstallationId,
        functions,
      },
    };
    const q = qualifyReleaseAppendInput(input, live(), profileName);
    // Only original selected observations; no credential or raw provider object.
    await persist(directory, 'observations.json', {
      recordId: input.recordId,
      inputDigest: q.digest,
      readiness: input.readiness,
    });
    assert.equal(
      (await reserve('APPEND_TRUSTED_RELEASE_ONCE', { recordId: config.recordId, inputDigest: q.digest })).durable,
      true,
    );
    qualifyReleaseAppendInput(input, live(), profileName);
    attempted = true;
    uncertain = true;
    const result = await ports.append(input);
    keysResult(result);
    assert.ok(
      result &&
        result.recordId === config.recordId &&
        typeof result.writeAttempted === 'boolean' &&
        typeof result.writeAcknowledged === 'boolean',
    );
    acknowledged = result.writeAcknowledged;
    if (result.classification === 'TRUSTED_RELEASE_APPEND_ACK_RUNTIME_QUALIFIED') {
      assert.ok(result.writeAttempted && acknowledged);
      uncertain = false;
      const receipt = reply('TRUSTED_RELEASE_COLLECT_APPEND_ACK', true, true, false);
      await persist(directory, 'receipt.json', receipt);
      return receipt;
    }
    assert.equal(result.classification, 'TRUSTED_RELEASE_APPEND_STOPPED');
    assert.equal(result.retryAuthorized, false);
    assert.ok(typeof result.ambiguousWrite === 'boolean');
    uncertain = result.ambiguousWrite;
    const receipt = reply('TRUSTED_RELEASE_COLLECT_STOPPED', attempted, acknowledged, uncertain);
    await persist(directory, 'receipt.json', receipt);
    return receipt;
  } catch {
    const receipt = reply('TRUSTED_RELEASE_COLLECT_STOPPED', attempted, acknowledged, uncertain);
    try {
      if (phaseOwned && directory) await persist(directory, 'receipt.json', receipt);
    } catch {
      /* Never retry or override uncertainty. */
    }
    return receipt;
  } finally {
    accessToken = undefined;
  }
}
