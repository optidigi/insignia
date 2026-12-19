// The selected release profile supplies app identity; it is not release authority or credential material.

import type * as SigningApplication from '@insignia/application';
import { CREDENTIAL_MARGIN_MS, SHOP_DOMAIN } from '@insignia/application';
import type { DurableCore } from '@insignia/database';
import type {
  createAdminOnlineIdentity,
  createFunctionOwnershipReconciler,
  createPublicationAdminAdapter,
  OnlineStaffGrant,
  PublicationTenant,
} from '@insignia/shopify';
import { hasAdminAccessScope, type RuntimeReleaseProfileName, resolveRuntimeReleaseProfile } from '@insignia/shopify';
export type SigningProvisionPlan = { keyId: number; firstDay: number; lastDay: number };
export type SigningRuntimeIdentity = { appClientId: string; appId: string; appOrigin: string };
type Operation =
  | 'VERIFY_IDENTITY'
  | 'EXCHANGE_ONLINE'
  | 'READ_INSTALLATION_OPEN'
  | 'READ_CONFIG_BEFORE'
  | 'READ_FUNCTIONS_BEFORE'
  | 'CREATE_PENDING'
  | 'PUBLISH_CONFIG'
  | 'READ_INSTALLATION_CLOSE'
  | 'READ_FUNCTIONS_CLOSE'
  | 'READ_CONFIG_CLOSE'
  | 'SCHEDULE_RETIREMENT'
  | 'ACTIVATE_KEY';
type AmbiguousOperation = 'CREATE_PENDING' | 'PUBLISH_CONFIG' | 'ACTIVATE_KEY' | null;
/** A run's current step: the operation it started last, or a check between operations. Nonsecret. */
type SigningProvisionStep = 'PLAN' | Operation | 'PRIOR_CONFIG' | 'RELEASE_READINESS';
export type SigningProvisionResult = {
  classification: 'SIGNING_KEY_CONFIG_PROVISIONED' | 'SIGNING_KEY_CONFIG_STOPPED';
  keyId: number | null;
  pendingCreateAttempted: boolean;
  pendingCreateAcknowledged: boolean;
  publicConfigWriteAttempted: boolean;
  publicConfigWriteAcknowledged: boolean;
  ambiguousPublicationSettledByRead: boolean;
  activationAttempted: boolean;
  activationAcknowledged: boolean;
  ambiguousOperation: AmbiguousOperation;
  retryAuthorized: false;
  quoteIssuanceAuthorized: false;
  receiptDurable: boolean;
};
/** One private, append-only run root per owner plan; each step is reserved durably before it runs. */
export type SigningRunJournal<O extends string, R> = {
  planSha256: string;
  reserve(operation: O): Promise<{ durable: boolean; operation: O }>;
  settle(operation: O, outcome: 'ACK' | 'STOP'): Promise<void>;
  /** Nonsecret evidence, such as the published config a tolerated pre-check replaces. */
  record(
    name: 'published-config-tolerance' | 'emergency-precheck' | 'emergency-publication' | 'emergency-readback',
    value: unknown,
  ): Promise<void>;
  finish(result: R): Promise<void>;
};
export type SigningProvisionJournal = SigningRunJournal<Operation, SigningProvisionResult>;
export interface SigningProvisionPorts {
  app: typeof SigningApplication;
  core: Pick<DurableCore, 'tenants' | 'signingKeys' | 'trustedReleaseRecords'>;
  identity: Pick<ReturnType<typeof createAdminOnlineIdentity>, 'verify' | 'exchangeOnline' | 'readInstallation'>;
  runtimeIdentity: SigningRuntimeIdentity;
  releaseProfile?: RuntimeReleaseProfileName;
  /** The signer process creates the pending key; web receives only its public half. */
  signer: {
    provision(request: SigningApplication.SignerProvisionRequest): Promise<SigningApplication.SignerProvisionResponse>;
  };
  now(): Date;
  journal: SigningProvisionJournal;
  /** Told each step as the run enters it, so a caller can name where a stopped run stopped. */
  observeStep?(step: SigningProvisionStep): void;
  bindProvider(
    grant: OnlineStaffGrant,
    isCurrent: () => Promise<void>,
    tenant: PublicationTenant,
  ): {
    admin: ReturnType<typeof createPublicationAdminAdapter>;
    observeFunctions(
      tenant: PublicationTenant,
      expected: SigningApplication.ExpectedFunctionBuild,
    ): ReturnType<ReturnType<typeof createFunctionOwnershipReconciler>['read']>;
  };
}

/** Maintained typed signing preparation. Historical operator bytes remain in Git; this is the maintained implementation. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** Runtime values come from the original built server configuration, not HTTP. */
export function qualifySigningRuntimeIdentity(input: SigningRuntimeIdentity, profile?: RuntimeReleaseProfileName) {
  const app = signingApp(profile);
  assert.deepEqual(Object.keys(input).sort(), ['appClientId', 'appId', 'appOrigin']);
  assert.equal(input.appClientId, app.appClientId);
  assert.equal(input.appId, app.appId);
  assert.equal(input.appOrigin, app.appOrigin);
  return Object.freeze({ ...input });
}

export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const operations = new Set<Operation>([
  'VERIFY_IDENTITY',
  'EXCHANGE_ONLINE',
  'READ_INSTALLATION_OPEN',
  'READ_CONFIG_BEFORE',
  'READ_FUNCTIONS_BEFORE',
  'CREATE_PENDING',
  'PUBLISH_CONFIG',
  'READ_INSTALLATION_CLOSE',
  'READ_FUNCTIONS_CLOSE',
  'READ_CONFIG_CLOSE',
  'SCHEDULE_RETIREMENT',
  'ACTIVATE_KEY',
]);

export function qualifySigningProvisionPlan(plan: SigningProvisionPlan) {
  assert.deepEqual(Object.keys(plan).sort(), ['firstDay', 'keyId', 'lastDay']);
  assert.ok(Number.isInteger(plan.keyId) && plan.keyId >= 1 && plan.keyId <= 65535);
  assert.ok(
    Number.isInteger(plan.firstDay) &&
      Number.isInteger(plan.lastDay) &&
      plan.firstDay >= 0 &&
      plan.lastDay <= 0x7fffffff &&
      plan.firstDay <= plan.lastDay,
  );
  return Object.freeze({ ...plan });
}
async function writePrivate(directory: string, name: string, value: unknown) {
  const file = await open(join(directory, name), 'wx', 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await open(directory, 'r');
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
export async function reserveSigningProvisionRun(
  directory: string,
  inputPlan: SigningProvisionPlan,
): Promise<SigningProvisionJournal> {
  return reserveSigningRun(
    directory,
    'm5-signing-provision-reservation-v1',
    qualifySigningProvisionPlan(inputPlan),
    operations,
  );
}
export async function reserveSigningRun<O extends string, R>(
  directory: string,
  version: string,
  plan: unknown,
  allowed: ReadonlySet<O>,
): Promise<SigningRunJournal<O, R>> {
  assert.ok(isAbsolute(directory) && resolve(directory) === directory);
  const parent = dirname(directory);
  assert.equal(await realpath(parent), parent);
  const stat = await lstat(parent);
  assert.ok(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.());
  await mkdir(directory, { mode: 0o700 });
  const parentHandle = await open(parent, 'r');
  try {
    await parentHandle.sync();
  } finally {
    await parentHandle.close();
  }
  const planSha256 = hash(plan);
  await writePrivate(directory, '000-reservation.json', { version, plan, planSha256, attempt: 1 });
  let sequence = 0;
  const reserved = new Set<O>();
  return {
    planSha256,
    async reserve(operation) {
      assert.ok(allowed.has(operation) && !reserved.has(operation));
      reserved.add(operation);
      const index = ++sequence;
      await writePrivate(directory, `${String(index).padStart(3, '0')}-${operation}.json`, {
        operation,
        index,
        planSha256,
        attempt: 1,
      });
      return { durable: true, operation };
    },
    async settle(operation, outcome) {
      assert.ok(reserved.has(operation) && ['ACK', 'STOP'].includes(outcome));
      await writePrivate(directory, `${operation}-settled.json`, { operation, outcome, retryAuthorized: false });
    },
    async record(name, value) {
      await writePrivate(directory, `${name}.json`, value);
    },
    async finish(result) {
      await writePrivate(directory, 'result.json', result);
    },
  };
}

/** Runs one step under its durable reservation and settles it ACK or STOP; never retries. */
export function journaledOperation<O extends string>(journal: Pick<SigningRunJournal<O, never>, 'reserve' | 'settle'>) {
  return async function operation<T>(name: O, action: () => Promise<T>): Promise<T> {
    const reserved = await journal.reserve(name);
    assert.equal(reserved?.durable, true);
    try {
      const value = await action();
      await journal.settle(name, 'ACK');
      return value;
    } catch (error) {
      try {
        await journal.settle(name, 'STOP');
      } catch {
        /* Never retry. */
      }
      throw error;
    }
  };
}

/** The Shopify app the selected release profile's versions belong to (production or Insignia Staging). */
export function signingApp(profile?: RuntimeReleaseProfileName) {
  return resolveRuntimeReleaseProfile(profile).app;
}
/** A store domain as Shopify issues it; the verified session token names the store. */
export function sameScope(actual: SigningApplication.KeyScope | null, expected: SigningApplication.KeyScope) {
  assert.ok(actual);
  for (const field of ['shopId', 'installationGeneration', 'authorizationGeneration', 'authorizationEpoch'] as const)
    assert.equal(actual[field], expected[field]);
}

/** The 32-hex authorization generation a published config is bound to, or null when it names none. */
function publishedAuthorizationGeneration(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    const hex = parsed && typeof parsed === 'object' ? (parsed as { generationHex?: unknown }).generationHex : null;
    return typeof hex === 'string' && /^[0-9a-f]{32}$/.test(hex) ? hex : null;
  } catch {
    return null;
  }
}

/** Narrow system boundaries are supplied only by the fixed executable or tests.
 * Public-config observation allows key activation, not quote issuance, Function
 * propagation or ProductConfig activation. Those existing gates stay separate. */
export async function provisionSigningKey(
  inputPlan: SigningProvisionPlan,
  idToken: string,
  ports: SigningProvisionPorts,
): Promise<SigningProvisionResult> {
  const releaseProfile = resolveRuntimeReleaseProfile(ports.releaseProfile);
  const app = releaseProfile.app;
  const flags = {
    pendingCreateAttempted: false,
    pendingCreateAcknowledged: false,
    publicConfigWriteAttempted: false,
    publicConfigWriteAcknowledged: false,
    ambiguousPublicationSettledByRead: false,
    activationAttempted: false,
    activationAcknowledged: false,
  };
  let uncertain: AmbiguousOperation = null,
    completed = false,
    keyId: number | null = null;
  const enter = (step: SigningProvisionStep) => {
    try {
      ports.observeStep?.(step);
    } catch {
      /* Observation never changes the run. */
    }
  };
  enter('PLAN');
  const journaled = journaledOperation(ports.journal);
  function operation<T>(name: Operation, action: () => Promise<T>): Promise<T> {
    enter(name);
    return journaled(name, action);
  }
  try {
    const plan = qualifySigningProvisionPlan(inputPlan);
    assert.equal(ports.journal.planSha256, hash(plan));
    keyId = plan.keyId;
    assert.ok(typeof idToken === 'string' && idToken.length > 0 && idToken.length <= 8192 && !/\s/.test(idToken));
    const start = ports.now().getTime();
    assert.ok(Number.isFinite(start));
    const identity = await operation('VERIFY_IDENTITY', () => ports.identity.verify(idToken));
    // The store is the one the verified session token names; every later read must agree with it.
    const shop = identity.shop;
    assert.match(shop, SHOP_DOMAIN);
    assert.ok(identity.staffId && identity.sessionId && identity.expiresAtMs > start);
    const grant = await operation('EXCHANGE_ONLINE', () => ports.identity.exchangeOnline(idToken, identity));
    assert.equal(grant.shop, shop);
    assert.equal(grant.staffId, identity.staffId);
    assert.ok(grant.appScopes.includes('write_products') && grant.userScopes.includes('write_products'));
    for (const scope of ['read_cart_transforms', 'read_validations'])
      assert.ok(hasAdminAccessScope(grant.appScopes, scope));
    const deadline = Math.min(start + 30000, identity.expiresAtMs, grant.expiresAtMs - CREDENTIAL_MARGIN_MS);
    function live() {
      const now = ports.now().getTime();
      assert.ok(Number.isFinite(now) && now >= start && now < deadline);
    }
    live();
    const provider = await operation('READ_INSTALLATION_OPEN', () => ports.identity.readInstallation(grant));
    assert.equal(provider.shop, shop);
    for (const scope of ['write_products', 'read_cart_transforms', 'read_validations'])
      assert.ok(provider.grantedScopes.includes(scope));
    const managedRead = await ports.core.tenants.getManagedInstallationState(shop);
    assert.ok(managedRead?.active);
    const managed = managedRead;
    assert.equal(`gid://shopify/Shop/${managed.shopifyShopId}`, provider.shopId);
    assert.equal(managed.externalInstallationId, provider.installationId);
    const active = await ports.core.tenants.getActiveAuthorizationScope({
      shopId: managed.shopId,
      installationGeneration: managed.currentGeneration,
    });
    assert.ok(active && active.shopDomain === shop && active.shopifyShopId === managed.shopifyShopId);
    const scope = {
      shopId: active.shopId,
      installationGeneration: active.installationGeneration,
      authorizationGeneration: active.authorizationGeneration,
      authorizationEpoch: active.authorizationEpoch,
    };
    const tenant = {
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      appId: app.appId,
      shopifyShopId: provider.shopId,
    };
    async function currentScope() {
      live();
      const state = await ports.core.tenants.getManagedInstallationState(shop);
      assert.ok(
        state?.active &&
          state.shopId === managed.shopId &&
          state.currentGeneration === scope.installationGeneration &&
          state.shopifyShopId === managed.shopifyShopId &&
          state.externalInstallationId === provider.installationId,
      );
      sameScope(await ports.core.tenants.getActiveAuthorizationScope(scope), scope);
      sameScope(await ports.core.signingKeys.getActiveScope(scope.shopId, scope.installationGeneration), scope);
      live();
    }
    function dayCoverage() {
      live();
      const day = ports.app.localDay(ports.now(), provider.ianaTimezone).ordinal;
      assert.ok(plan.firstDay <= day && plan.lastDay >= day + 2);
    }
    dayCoverage();
    await currentScope();
    const { admin, observeFunctions } = ports.bindProvider(grant, currentScope, tenant);
    const lifecycle = new ports.app.SigningKeyLifecycle(ports.core.signingKeys);
    const rows = await ports.core.signingKeys.list(scope);
    // A stopped run of this same plan left its pending key (#334): resume with it, never a new seed.
    const resumed = rows.find((row) => row.id === plan.keyId);
    assert.ok(
      !resumed ||
        (resumed.state === 'pending' &&
          resumed.firstDay === plan.firstDay &&
          resumed.lastDay === plan.lastDay &&
          resumed.wrappingKeyId),
    );
    assert.ok(rows.filter((row) => row.state !== 'destroyed' && row.id !== plan.keyId).length < 4);
    const prior = await operation('READ_CONFIG_BEFORE', () => admin.read({ ...tenant, field: 'public_config' }));
    enter('PRIOR_CONFIG');
    // Owner decision, 17 November 2026: uninstall removes the Functions but not this shop metafield,
    // so a reinstall finds the earlier installation's config. While this installation has no key but
    // this plan's own pending one (a first provisioning, or its resumed stopped run), a config bound
    // to another authorization generation (immutable and unique per installation generation) is
    // replaced by compare-and-set on its digest below; it can admit nothing for this installation.
    const kept = rows.filter((row) => row.state !== 'destroyed');
    const earlier =
      prior !== null && kept.every((row) => row.id === plan.keyId && row.state === 'pending')
        ? publishedAuthorizationGeneration(prior.value)
        : null;
    if (prior !== null && earlier !== null && earlier !== scope.authorizationGeneration.replaceAll('-', ''))
      // The public config holds no secrets; keep what the publication below replaces, and why.
      await ports.journal.record('published-config-tolerance', {
        publishedSha256: createHash('sha256').update(prior.value).digest('hex'),
        compareDigest: prior.compareDigest,
        differences: [`earlier installation config ${earlier} replaced`],
      });
    else if (kept.length) {
      // The published config is the expected one, or an earlier publication that this run's pending
      // key, its retirement shortening, a revocation or an epoch bump has since only tightened.
      const expected = await lifecycle.desiredPublicConfig(scope, ports.now());
      const differences = ports.app.rotationRepublishDifferences(expected, prior?.value ?? null, plan.keyId);
      assert.ok(differences);
      if (differences.length)
        await ports.journal.record('published-config-tolerance', {
          publishedSha256:
            typeof prior?.value === 'string' ? createHash('sha256').update(prior.value).digest('hex') : null,
          compareDigest: prior?.compareDigest ?? null,
          differences,
        });
    }
    // No key at all: nothing may be published yet, except an earlier installation's config (above).
    // A config claiming this installation's own generation, or none, stops.
    else assert.equal(prior, null);
    let ready:
      | {
          artifactScope: SigningApplication.FunctionArtifactScope;
          trusted: NonNullable<Awaited<ReturnType<SigningProvisionPorts['core']['trustedReleaseRecords']['read']>>>;
          observed: Awaited<ReturnType<ReturnType<SigningProvisionPorts['bindProvider']>['observeFunctions']>>;
        }
      | undefined;
    function assertCachedReadiness() {
      assert.ok(ready);
      ports.app.assertProductionFunctionArtifactReady({
        scope: ready.artifactScope,
        expectedBuild: ready.trusted.expectedBuild,
        attestation: ready.trusted.record.attestation,
        observation: ready.observed.observation,
        now: ports.now(),
        maxObservationAgeMs: 30000,
      });
    }
    async function readiness(name: Operation) {
      enter('RELEASE_READINESS');
      await currentScope();
      dayCoverage();
      const artifactScope = {
        shopId: scope.shopId,
        installationGeneration: scope.installationGeneration,
        appClientId: app.appClientId,
      };
      const trusted = await ports.core.trustedReleaseRecords.read({
        scope: artifactScope,
        expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
        now: ports.now(),
      });
      assert.ok(trusted);
      assert.equal(trusted.expectedBuild.appVersionRef, releaseProfile.activeVersionRef);
      assert.equal(trusted.expectedBuild.sourceCommit, releaseProfile.functionsSourceCommit);
      const observed = await operation(name, () => observeFunctions(tenant, trusted.expectedBuild));
      await currentScope();
      dayCoverage();
      ready = { artifactScope, trusted, observed };
      assertCachedReadiness();
    }
    const beforeWrite = () => {
      try {
        live();
        dayCoverage();
        assertCachedReadiness();
        return true;
      } catch {
        return false;
      }
    };
    await readiness('READ_FUNCTIONS_BEFORE');
    // A resumed pending key is acknowledged by the read above; it is not created again.
    if (resumed) flags.pendingCreateAcknowledged = true;
    else
      await operation('CREATE_PENDING', async () => {
        await currentScope();
        dayCoverage();
        assertCachedReadiness();
        flags.pendingCreateAttempted = true;
        uncertain = 'CREATE_PENDING';
        if (!beforeWrite()) throw new Error('Signing write authority expired');
        await ports.signer.provision({
          version: 1,
          scope,
          keyId: plan.keyId,
          firstDay: plan.firstDay,
          lastDay: plan.lastDay,
        });
        flags.pendingCreateAcknowledged = true;
        uncertain = null;
      });
    const pending = (await ports.core.signingKeys.list(scope)).find((row) => row.id === plan.keyId);
    assert.ok(pending?.state === 'pending' && pending.wrappingKeyId);
    // Owner decision, 11 November 2026: keys do not expire routinely, so the key this rotation
    // retires gets a bounded window now, before publication. Published and stored configs then
    // agree when activation makes it retiring; its offers still verify through planned day + 2.
    const retiring = (await ports.core.signingKeys.list(scope)).find((row) => row.state === 'active');
    if (retiring) {
      const retireThrough =
        ports.app.localDay(ports.now(), provider.ianaTimezone).ordinal + ports.app.RETIREMENT_GRACE_DAYS;
      if (retiring.lastDay > retireThrough)
        await operation('SCHEDULE_RETIREMENT', async () => {
          await currentScope();
          dayCoverage();
          assertCachedReadiness();
          await lifecycle.scheduleRetirement(scope, retiring.id, retireThrough, beforeWrite);
        });
      const scheduled = (await ports.core.signingKeys.list(scope)).find((row) => row.id === retiring.id);
      assert.ok(scheduled?.state === 'active' && scheduled.lastDay <= Math.max(retireThrough, scheduled.firstDay));
    }
    const desired = await lifecycle.desiredPublicConfig(scope);
    await currentScope();
    dayCoverage();
    assertCachedReadiness();
    const publication = await operation('PUBLISH_CONFIG', async () => {
      assertCachedReadiness();
      flags.publicConfigWriteAttempted = true;
      uncertain = 'PUBLISH_CONFIG';
      try {
        const result = await admin.set(
          { ...tenant, field: 'public_config', value: desired.value, compareDigest: prior?.compareDigest ?? null },
          () => {
            try {
              dayCoverage();
              assertCachedReadiness();
              return true;
            } catch {
              return false;
            }
          },
        );
        assert.equal(result.observed.value, desired.value);
        flags.publicConfigWriteAcknowledged = true;
        flags.ambiguousPublicationSettledByRead = result.kind === 'applied_after_ambiguous_response';
        uncertain = null;
        return result;
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'kind' in error &&
          ['cas_conflict', 'not_dispatched'].includes(String(error.kind))
        )
          uncertain = null;
        throw error;
      }
    });
    assert.equal(publication.observed.value, desired.value);
    const closing = await operation('READ_INSTALLATION_CLOSE', () => ports.identity.readInstallation(grant));
    assert.deepEqual(closing, provider);
    await readiness('READ_FUNCTIONS_CLOSE');
    const observed = await operation('READ_CONFIG_CLOSE', () => admin.read({ ...tenant, field: 'public_config' }));
    assert.equal(observed?.value, desired.value);
    await currentScope();
    dayCoverage();
    assertCachedReadiness();
    await operation('ACTIVATE_KEY', async () => {
      assertCachedReadiness();
      flags.activationAttempted = true;
      uncertain = 'ACTIVATE_KEY';
      await lifecycle.activate(scope, plan.keyId, beforeWrite);
      flags.activationAcknowledged = true;
      uncertain = null;
    });
    await currentScope();
    dayCoverage();
    const activated = await lifecycle.desiredPublicConfig(scope);
    assert.equal(activated.value, desired.value);
    ports.app.requireIssuanceReady({
      config: activated,
      keyId: plan.keyId,
      acceptedDay: ports.app.localDay(ports.now(), provider.ianaTimezone).ordinal,
    });
    completed = true;
  } catch {
    /* Only closed facts survive; private provider/DB errors never do. */
  }
  const result: SigningProvisionResult = {
    classification: completed ? 'SIGNING_KEY_CONFIG_PROVISIONED' : 'SIGNING_KEY_CONFIG_STOPPED',
    keyId,
    ...flags,
    ambiguousOperation: uncertain,
    retryAuthorized: false,
    quoteIssuanceAuthorized: false,
    receiptDurable: true,
  };
  try {
    await ports.journal.finish(result);
  } catch {
    result.classification = 'SIGNING_KEY_CONFIG_STOPPED';
    result.receiptDurable = false;
  }
  return result;
}
