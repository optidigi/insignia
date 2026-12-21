import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RUNTIME_RELEASE_PROFILES } from '@insignia/shopify';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import { handleAdminRequest } from '../../src/server/admin/http.ts';
import type { SigningOwnerConfiguration } from '../../src/server/admin/signing-owner-action.ts';
import { createSigningOwnerAction } from '../../src/server/admin/signing-owner-action.ts';
import { adminServices, required } from './support/fixtures.mts';
import { acceptedRuntimeIdentity, fixture } from './support/signing-owner-fixture.mts';

async function bound() {
  const f = await fixture();
  const binding = {
    shop: 'insignia-rewrite-dev.myshopify.com',
    shopId: 'gid://shopify/Shop/123',
    installationId: 'gid://shopify/AppInstallation/321',
    tenantShopId: f.scope.shopId,
    installationGeneration: '1',
    authorizationGeneration: f.scope.authorizationGeneration,
    authorizationEpoch: 0,
  };
  const actor = {
    ...binding,
    canRead: true,
    canEdit: true,
    staffId: '1',
    sessionId: 'synthetic-session',
    expiresAtMs: f.ports.now().getTime() + 60000,
  };
  const config: SigningOwnerConfiguration = {
    binding,
    plan: f.plan,
    directory: join(f.directory, 'owner-attempt'),
  };
  return { ...f, config, actor, action: createSigningOwnerAction(config, f.ports) };
}
async function settled(f: Awaited<ReturnType<typeof bound>>) {
  for (let n = 0; n < 200; n++) {
    const status = await f.action.status(f.actor);
    if (status.state !== 'PENDING') return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Synthetic operator did not settle');
}

test('fixed owner action completes original crypto/lifecycle/readback gates exactly once', async () => {
  const f = await bound();
  try {
    assert.equal((await f.action.status(f.actor)).state, 'READY');
    assert.equal((await f.action.start(f.actor, 'synthetic-token')).state, 'PENDING');
    assert.notEqual((await f.action.start(f.actor, 'synthetic-token')).state, 'READY');
    assert.equal((await settled(f)).state, 'PROVISIONED');
    assert.equal(f.rows.length, 1);
    assert.equal(required(f.rows[0]).state, 'active');
    const priorRequests = f.requests.length;
    assert.equal((await f.action.start(f.actor, 'synthetic-token')).state, 'PROVISIONED');
    assert.equal(f.requests.length, priorRequests);
    assert.equal((await f.action.status(f.actor)).quoteIssuanceAuthorized, false);
  } finally {
    await f.close();
  }
});

test('internal publication preparation settles signing once and reuses the durable result', async () => {
  const f = await bound();
  try {
    assert.equal((await f.action.prepare(f.actor, 'synthetic-token')).state, 'PROVISIONED');
    assert.equal(f.rows.length, 1);
    const attempts = f.requests.length;
    assert.equal((await f.action.prepare(f.actor, 'different-synthetic-token')).state, 'PROVISIONED');
    assert.equal(f.requests.length, attempts);
    assert.equal((await f.action.status(f.actor)).quoteIssuanceAuthorized, false);
  } finally {
    await f.close();
  }
});

test('internal signing accepts Function write grants that imply the required reads', async () => {
  const f = await bound();
  const exchange = f.ports.identity.exchangeOnline;
  f.ports.identity.exchangeOnline = async (...args) => ({
    ...(await exchange(...args)),
    appScopes: ['write_products', 'write_cart_transforms', 'write_validations'],
  });
  try {
    assert.equal((await f.action.prepare(f.actor, 'synthetic-token')).state, 'PROVISIONED');
    assert.equal(f.rows.length, 1);
    assert.equal(required(f.rows[0]).state, 'active');
  } finally {
    await f.close();
  }
});

test('a foreign runtime app cannot use the private signing capability or reserve its attempt', async () => {
  const f = await bound();
  try {
    assert.throws(() =>
      createSigningOwnerAction(f.config, {
        ...f.ports,
        runtimeIdentity: {
          ...acceptedRuntimeIdentity,
          appClientId: 'foreign-client',
        },
      }),
    );
    assert.equal(f.rows.length, 0);
    await assert.rejects(readFile(join(f.config.directory, 'owner-binding.json')), { code: 'ENOENT' });
  } finally {
    await f.close();
  }
});

test('the owner action provisions through the signer port and never holds a wrapping key', async () => {
  const f = await bound();
  try {
    assert.equal('ring' in f.config, false);
    assert.equal('ring' in f.ports, false);
    assert.equal((await f.action.start(f.actor, 'synthetic-token')).state, 'PENDING');
    assert.equal((await settled(f)).state, 'PROVISIONED');
    assert.equal(f.rows.length, 1);
    assert.equal(required(f.rows[0]).state, 'active');
    assert.deepEqual(f.provisioned, [
      { version: 1, scope: f.scope, keyId: f.plan.keyId, firstDay: f.plan.firstDay, lastDay: f.plan.lastDay },
    ]);
    assert.throws(() =>
      createSigningOwnerAction(
        { ...f.config, ring: { currentKeyId: 'x', keys: { x: Buffer.alloc(32, 1) } } } as SigningOwnerConfiguration,
        f.ports,
      ),
    );
  } finally {
    await f.close();
  }
});

test('drifted native Function observation stays stopped and a fresh browser click cannot restart it', async () => {
  const f = await bound();
  try {
    f.observed.transform.inputQuerySha256 = 'a'.repeat(64);
    await f.action.start(f.actor, 'synthetic-token');
    assert.equal((await settled(f)).state, 'STOPPED');
    assert.equal(f.rows.length, 0);
    assert.equal((await f.action.start(f.actor, 'different-synthetic-token')).state, 'STOPPED');
  } finally {
    await f.close();
  }
});

test('a partial or hostile result cannot become a qualified owner status', async () => {
  const f = await bound();
  try {
    f.observed.transform.inputQuerySha256 = 'a'.repeat(64);
    await f.action.start(f.actor, 'synthetic-token');
    await settled(f);
    await writeFile(
      join(f.config.directory, 'result.json'),
      JSON.stringify({
        classification: 'SIGNING_KEY_CONFIG_PROVISIONED',
        keyId: 7,
        retryAuthorized: false,
        quoteIssuanceAuthorized: false,
        receiptDurable: true,
        activationAcknowledged: true,
        publicConfigWriteAcknowledged: true,
        token: 'synthetic-secret',
      }),
    );
    assert.notEqual((await f.action.status(f.actor)).state, 'PROVISIONED');
  } finally {
    await f.close();
  }
});

test('missing or expired trusted release keeps setup waiting without consuming its attempt', async () => {
  const f = await bound();
  try {
    f.record.record.attestation.expiresAt = f.ports.now().toISOString();
    assert.equal((await f.action.status(f.actor)).state, 'WAITING_FOR_VERIFICATION');
    assert.equal((await f.action.start(f.actor, 'synthetic-token')).state, 'WAITING_FOR_VERIFICATION');
    assert.equal(f.rows.length, 0);
    await assert.rejects(readFile(join(f.config.directory, '000-reservation.json')), { code: 'ENOENT' });
  } finally {
    await f.close();
  }
});
test('an ambiguous public-config write remains uncertain without another mutation or activation', async () => {
  const f = await bound();
  try {
    const original = f.transport.execute;
    let writes = 0;
    f.transport.execute = async (request) => {
      if (request.operation === 'set') {
        writes++;
        throw new Error('SYNTHETIC_PROVIDER_SECRET');
      }
      return original(request);
    };
    const status = await f.action.prepare(f.actor, 'synthetic-token');
    assert.equal(status.state, 'UNCERTAIN');
    assert.equal(writes, 1);
    assert.equal(required(f.rows[0]).state, 'pending');
    assert.equal((await f.action.prepare(f.actor, 'new-synthetic-token')).state, 'UNCERTAIN');
    assert.equal(writes, 1);
    assert.ok(!JSON.stringify(status).includes('SYNTHETIC_PROVIDER_SECRET'));
  } finally {
    await f.close();
  }
});

test('HTTP refuses foreign origin, missing authentication and browser plan inputs before reserving', async (t) => {
  const f = await bound();
  t.mock.timers.enable({ apis: ['Date'], now: f.ports.now() });
  try {
    const origin = 'https://app.insigniacustomizer.com';
    const services = adminServices({ appOrigin: origin, authenticate: async () => f.actor, signingOwner: f.action });
    const request = (body: unknown, headers: Record<string, string> = {}) =>
      new Request(`${origin}/api/admin/signing`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer synthetic-token',
          Origin: origin,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      });
    for (const [body, headers, status] of [
      [{ action: 'setup' }, { Authorization: '' }, 401],
      [{ action: 'setup' }, { Origin: 'https://foreign.example' }, 403],
      [{ action: 'setup', keyId: 9 }, {}, 422],
      [{ action: 'setup', ring: {} }, {}, 422],
      [{ action: 'setup', installationGeneration: '2' }, {}, 422],
      [{ action: 'setup', activeAppVersionRef: 'fake' }, {}, 422],
    ] satisfies [unknown, Record<string, string>, number][]) {
      assert.equal((await handleAdminRequest(request(body, headers), services, { kind: 'signing' })).status, status);
    }
    assert.equal((await f.action.status(f.actor)).state, 'READY');
    assert.equal((await handleAdminRequest(request({ action: 'setup' }), services, { kind: 'signing' })).status, 202);
    await settled(f);
  } finally {
    await f.close();
  }
});

test('current authorization generation or provider installation mismatch cannot create a key', async () => {
  const f = await bound();
  try {
    f.scope.authorizationEpoch = 1;
    await assert.rejects(f.action.start(f.actor, 'synthetic-token'));
    f.scope.authorizationEpoch = 0;
    f.identity.readInstallation = async () => ({
      shop: f.actor.shop,
      shopId: f.actor.shopId,
      installationId: 'gid://shopify/AppInstallation/999',
      ianaTimezone: 'Asia/Tokyo',
      grantedScopes: ['write_products', 'read_cart_transforms', 'read_validations'],
    });
    await f.action.start(f.actor, 'synthetic-token');
    assert.equal((await settled(f)).state, 'STOPPED');
    assert.equal(f.rows.length, 0);
  } finally {
    await f.close();
  }
});

test('restart after a reserved incomplete run is uncertain and cannot start another operator', async () => {
  const f = await bound();
  let release: ((identity: Awaited<ReturnType<typeof f.identity.verify>>) => void) | undefined;
  let entered: (() => void) | undefined;
  const verification = new Promise<Awaited<ReturnType<typeof f.identity.verify>>>((resolve) => {
    release = resolve;
  });
  const verificationEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    f.identity.verify = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      required(entered)();
      return verification;
    };
    await f.action.start(f.actor, 'synthetic-token');
    await verificationEntered;
    const restarted = createSigningOwnerAction(f.config, f.ports);
    assert.equal((await restarted.status(f.actor)).state, 'UNCERTAIN');
    assert.equal((await restarted.start(f.actor, 'new-synthetic-token')).state, 'UNCERTAIN');
    assert.equal(f.rows.length, 0);
  } finally {
    required(release)({
      shop: 'wrong.myshopify.com',
      staffId: '1',
      sessionId: 'synthetic-session',
      expiresAtMs: Date.now() + 60000,
    });
    await settled(f);
    await f.close();
  }
});

test('nonregular, wrong-mode and hostile closed status files cannot block or qualify status', async () => {
  const f = await bound();
  try {
    // A readable terminal result can precede the final fsync/cleanup. Tamper
    // only after the owning execution has completed, through its existing API.
    assert.equal((await f.action.prepare(f.actor, 'synthetic-token')).state, 'PROVISIONED');
    const path = join(f.config.directory, 'owner-result.json');
    await writeFile(
      path,
      '{"version":"m5-signing-owner-action-v1","state":"PROVISIONED","actionAvailable":false,"retryAuthorized":false,"quoteIssuanceAuthorized":false,"token":"synthetic"}',
    );
    assert.equal((await f.action.status(f.actor)).state, 'UNCERTAIN');
    await writeFile(path, '{}');
    await chmod(path, 0o644);
    assert.equal((await f.action.status(f.actor)).state, 'UNCERTAIN');
    await rm(path);
    assert.equal(spawnSync('/usr/bin/mkfifo', ['-m', '600', path]).status, 0);
    const result = await Promise.race([
      f.action.status(f.actor),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('FIFO blocked status')), 500)),
    ]);
    assert.equal(result.state, 'UNCERTAIN');
  } finally {
    await f.close();
  }
});

test('an unbound installation never reserves or invokes signing', async () => {
  const fallback = await fixture();
  const directory = await mkdtemp(join(tmpdir(), 'signing-owner-'));
  try {
    const config = {
      directory: join(directory, 'attempt'),
      plan: { keyId: 7, firstDay: 20000, lastDay: 20002 },
      binding: {
        shop: 'insignia-rewrite-dev.myshopify.com',
        shopId: 'gid://shopify/Shop/123',
        installationId: 'gid://shopify/AppInstallation/321',
        tenantShopId: 'tenant',
        installationGeneration: '1',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 0,
      },
    };
    const action = createSigningOwnerAction(config, {
      ...fallback.ports,
      runtimeIdentity: acceptedRuntimeIdentity,
    });
    const actor = {
      ...config.binding,
      installationGeneration: '2',
      canRead: true,
      canEdit: true,
      staffId: '1',
      sessionId: 'session',
      expiresAtMs: Date.now() + 60000,
    };
    await assert.rejects(action.start(actor, 'synthetic'), /unavailable/);
    await assert.rejects(action.status(actor), /unavailable/);
  } finally {
    await fallback.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent authenticated publication preparation shares one settled signing attempt', async () => {
  const f = await bound();
  try {
    const results = await Promise.all([
      f.action.prepare(f.actor, 'synthetic-token'),
      f.action.prepare(f.actor, 'synthetic-token'),
    ]);
    assert.deepEqual(
      results.map((result) => result.state),
      ['PROVISIONED', 'PROVISIONED'],
    );
    assert.equal(f.rows.length, 1);
    assert.equal(f.requests.filter((operation) => operation === 'set').length, 1);
  } finally {
    await f.close();
  }
});

test('signing consumes only its selected trusted version and preserves exact dated owner binding', async () => {
  // The rollback release of the same app: another reviewed version than the fixture's running release, maybe with
  // another Function build.
  const {
    name: profile,
    activeVersionRef: version,
    functionsSourceCommit: sourceCommit,
  } = required(
    RUNTIME_RELEASE_PROFILES.find(({ name, app }) => app.appId === PRODUCTION.app.appId && name !== PRODUCTION.name),
  );
  const f = await bound();
  try {
    const historical = f.record;
    // Only the version differs, so only the version check can refuse this record.
    const otherVersion = { ...historical, expectedBuild: { ...historical.expectedBuild, sourceCommit } };
    const reads: Parameters<typeof f.ports.core.trustedReleaseRecords.read>[0][] = [];
    f.setReleaseReader(async (request) => {
      reads.push(request);
      return otherVersion;
    });
    const action = createSigningOwnerAction(f.config, { ...f.ports, releaseProfile: profile });
    assert.equal((await action.status(f.actor)).state, 'WAITING_FOR_VERIFICATION');
    assert.equal(required(reads.at(-1)).expectedActiveAppVersionRef, version);
    assert.equal(f.rows.length, 0);
    assert.equal(f.requests.length, 0);
    const selected = {
      ...historical,
      expectedBuild: { ...historical.expectedBuild, appVersionRef: version, sourceCommit },
      record: {
        ...historical.record,
        attestation: { ...historical.record.attestation, appVersionRef: version, sourceCommit },
      },
    };
    f.setReleaseReader(async (request) => {
      reads.push(request);
      return selected;
    });
    assert.equal((await action.prepare(f.actor, 'synthetic-token')).state, 'PROVISIONED');
    assert.ok(reads.every((request) => request.expectedActiveAppVersionRef === version));
    const path = join(f.config.directory, 'owner-binding.json');
    const bytes = await readFile(path);
    assert.equal(JSON.parse(bytes.toString('utf8')).activeAppVersionRef, version);
    const previousProfile = createSigningOwnerAction(f.config, f.ports);
    assert.equal((await previousProfile.status(f.actor)).state, 'UNCERTAIN');
    assert.deepEqual(await readFile(path), bytes);
  } finally {
    await f.close();
  }
});

test('an armed emergency plan runs from the owner action, never from publication preparation, without release verification', async () => {
  const f = await bound();
  try {
    await f.lifecycle.createPending({ scope: f.scope, keyId: 1, firstDay: f.plan.firstDay - 1, lastDay: 0x7fffffff });
    await f.lifecycle.activate(f.scope, 1);
    f.setPublicValue((await f.lifecycle.desiredPublicConfig(f.scope)).value);
    // No trusted release record: the emergency only tightens the published config.
    f.setReleaseReader(async () => null);
    const config: SigningOwnerConfiguration = {
      ...f.config,
      plan: { revokeKeyIds: [1], bumpEpoch: true, allowNoActiveKey: true, reason: 'suspected leak' },
    };
    const action = createSigningOwnerAction(config, f.ports);
    const settledAction = async (candidate: typeof action) => settled({ ...f, action: candidate });
    assert.equal((await action.status(f.actor)).state, 'READY');
    // Publication preparation reports status only; it never starts an emergency.
    assert.equal((await action.prepare(f.actor, 'synthetic-token')).state, 'READY');
    assert.equal(f.scope.authorizationEpoch, 0);
    assert.equal((await action.start(f.actor, 'synthetic-token')).state, 'PENDING');
    // After the bump the binding still holds: the epoch is the one this plan produced.
    assert.equal((await settledAction(action)).state, 'PROVISIONED');
    assert.equal(f.scope.authorizationEpoch, 1);
    assert.equal(JSON.parse(f.publicValue() ?? '{}').keys[0].revoked, true);
    // A rotation plan bound to the old epoch is refused; the next rotation carries the bumped one.
    await assert.rejects(
      createSigningOwnerAction({ ...f.config, directory: join(f.directory, 'rotation') }, f.ports).status(f.actor),
    );
    // Another emergency plan bound to the old epoch cannot reuse this plan's bump.
    const other = createSigningOwnerAction(
      { ...config, directory: join(f.directory, 'other'), plan: { ...config.plan, revokeKeyIds: [] } },
      f.ports,
    );
    assert.equal((await other.status(f.actor)).state, 'READY');
    assert.equal((await other.start(f.actor, 'synthetic-token')).state, 'PENDING');
    assert.equal((await settledAction(other)).state, 'STOPPED');
    assert.equal(f.scope.authorizationEpoch, 1);
  } finally {
    await f.close();
  }
});
