import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as app from '@insignia/application';
import { createPublicationAdminAdapter, type PublicationAdminTransport } from '@insignia/shopify';
import { PRODUCTION, PRODUCTION_FUNCTIONS } from '../../../../../scripts/release/profile-fixture.mts';
import { reserveSigningProvisionRun, type SigningProvisionPorts } from '../../../src/server/admin/signing-provision.ts';
import { fixtureCore } from './durable-core.mts';
import { array, record as object, required, text, unexpected } from './fixtures.mts';

export const acceptedRuntimeIdentity = {
  appClientId: PRODUCTION.app.appClientId,
  appId: PRODUCTION.app.appId,
  appOrigin: PRODUCTION.app.appOrigin,
};

const _require = createRequire(new URL('../../../package.json', import.meta.url));
const clockStart = Date.parse('2026-10-11T12:00:00.000Z');
export async function fixture({ initial = clockStart, shop = 'insignia-rewrite-dev.myshopify.com' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-signing-control-'));
  const scope = {
    shopId: 'synthetic-shop',
    installationGeneration: '1',
    authorizationGeneration: '11111111-1111-4111-8111-111111111111',
    authorizationEpoch: 0,
  };
  let current = initial,
    publicValue: string | null = null;
  const rows: app.DurableSigningKey[] = [];
  const epochCommands = new Map<string, { requestDigest: string; epoch: number }>();
  // In-memory stand-in with the durable store's rules (packages/database signing-keys repository).
  const store: app.SigningKeyStore = {
    async revoke(input, keyId) {
      if (input.authorizationEpoch !== scope.authorizationEpoch)
        throw new Error('Inactive or stale signing installation');
      const row = rows.find((candidate) => candidate.id === keyId);
      if (!row || !['pending', 'active', 'retiring'].includes(row.state))
        throw new Error('Revocable signing key required');
      Object.assign(row, {
        state: 'revoked',
        privateEnvelope: null,
        wrappingKeyId: null,
        lastDay: Math.min(row.lastDay, Math.max(row.firstDay, Math.floor(current / 86_400_000) + 3)),
      });
    },
    destroy: unexpected,
    destroyInactiveInstallationKeys: unexpected,
    async incrementEpoch({ scope: input, commandKey, requestDigest }) {
      const previous = epochCommands.get(commandKey);
      if (previous) {
        if (previous.requestDigest !== requestDigest) throw new Error('Epoch command digest conflict');
        return previous.epoch;
      }
      if (input.authorizationEpoch !== scope.authorizationEpoch) throw new Error('Stale authorization identity');
      scope.authorizationEpoch += 1;
      epochCommands.set(commandKey, { requestDigest, epoch: scope.authorizationEpoch });
      return scope.authorizationEpoch;
    },
    async getActiveScope() {
      return scope;
    },
    async list() {
      return rows;
    },
    async createPending(x) {
      rows.push({ ...x, ...x.scope, id: x.keyId, state: 'pending' });
    },
    rewrap: unexpected,
    async scheduleRetirement(_, keyId, lastDay) {
      const row = rows.find((candidate) => candidate.id === keyId);
      if (row?.state !== 'active') throw new Error('Active signing key required for retirement scheduling');
      row.lastDay = Math.min(row.lastDay, Math.max(row.firstDay, lastDay));
    },
    async activate(_, keyId) {
      const target = rows.find((candidate) => candidate.id === keyId);
      if (target?.state !== 'pending' || !target.privateEnvelope || !target.wrappingKeyId)
        throw new Error('Pending signing key required');
      for (const row of rows)
        if (row.id === keyId) row.state = 'active';
        else if (row.state === 'active')
          Object.assign(row, { state: 'retiring', privateEnvelope: null, wrappingKeyId: null });
    },
  };
  const identity: SigningProvisionPorts['identity'] = {
    async verify() {
      return {
        shop,
        staffId: '1',
        sessionId: 'synthetic-session',
        expiresAtMs: initial + 60000,
      };
    },
    async exchangeOnline() {
      return {
        shop,
        staffId: '1',
        accessToken: 'SYNTHETIC_ONLINE_SECRET',
        expiresAtMs: initial + 120000,
        appScopes: ['write_products', 'read_cart_transforms', 'read_validations'],
        userScopes: ['write_products'],
      };
    },
    async readInstallation() {
      return {
        shop,
        shopId: 'gid://shopify/Shop/123',
        installationId: 'gid://shopify/AppInstallation/321',
        ianaTimezone: 'Asia/Tokyo',
        grantedScopes: ['write_products', 'read_cart_transforms', 'read_validations'],
      };
    },
  };
  const observed = {
    shopId: scope.shopId,
    installationGeneration: '1',
    appClientId: PRODUCTION.app.appClientId,
    observedAt: new Date(initial).toISOString(),
    transform: {
      functionId: 'synthetic-transform',
      handle: 'insignia-experimental-v2-transform',
      apiType: 'cart_transform',
      apiVersion: PRODUCTION_FUNCTIONS.apiVersion,
      inputQuerySha256: PRODUCTION_FUNCTIONS.transform.inputQuerySha256,
    },
    validation: {
      functionId: 'synthetic-validation',
      handle: 'insignia-experimental-v2-validation',
      apiType: 'cart_checkout_validation',
      apiVersion: PRODUCTION_FUNCTIONS.apiVersion,
      inputQuerySha256: PRODUCTION_FUNCTIONS.validation.inputQuerySha256,
    },
  } satisfies app.FunctionObjectObservation;
  const expected = {
    schemaVersion: 1,
    shopId: scope.shopId,
    installationGeneration: '1',
    appClientId: observed.appClientId,
    appVersionRef: PRODUCTION.activeVersionRef,
    devPreviewRef: null,
    sourceCommit: PRODUCTION.functionsSourceCommit,
    transform: {
      ...observed.transform,
      wasmSha256: PRODUCTION_FUNCTIONS.transform.wasmSha256,
    },
    validation: {
      ...observed.validation,
      wasmSha256: PRODUCTION_FUNCTIONS.validation.wasmSha256,
    },
  } satisfies app.ExpectedFunctionBuild;
  const record = {
    activeVersionEvidenceSha256: 'a'.repeat(64),
    evidenceDigest: 'b'.repeat(64),
    record: {
      version: 'm5-trusted-release-v1' as const,
      recordId: 'synthetic-record',
      activeAppVersionRef: expected.appVersionRef,
      attestation: {
        ...expected,
        evidenceKind: 'RELEASE_BOUND' as const,
        observedAt: observed.observedAt,
        expiresAt: new Date(initial + 30000).toISOString(),
      },
    },
    expectedBuild: expected,
  };
  let releaseRead: SigningProvisionPorts['core']['trustedReleaseRecords']['read'] = async () => record;
  const core = fixtureCore({
    signingKeys: store,
    tenants: {
      async getManagedInstallationState() {
        return {
          active: true,
          shopDomain: shop,
          shopId: scope.shopId,
          currentGeneration: scope.installationGeneration,
          shopifyShopId: '123',
          externalInstallationId: 'gid://shopify/AppInstallation/321',
        };
      },
      async getActiveAuthorizationScope() {
        return { ...scope, shopDomain: shop, shopifyShopId: '123' };
      },
    },
    trustedReleaseRecords: {
      read: (request) => releaseRead(request),
    },
  });
  const requests: string[] = [];
  // Off by default (a constant digest); `strictCompareAndSet()` makes the digest follow the value and
  // rejects a write whose compareDigest is stale, as Shopify does.
  let strictCas = false;
  const compareDigest = () =>
    strictCas
      ? createHash('sha256')
          .update(publicValue ?? '')
          .digest('hex')
      : 'a'.repeat(64);
  const transport: PublicationAdminTransport = {
    async execute(x) {
      requests.push(x.operation);
      const value = () => ({
        owner: { id: 'gid://shopify/Shop/123' },
        namespace: `app--${PRODUCTION.app.appId}`,
        key: 'insignia_public_config_v2',
        type: 'json',
        value: publicValue,
        compareDigest: compareDigest(),
      });
      if (x.operation === 'read_shop')
        return {
          status: 200,
          body: { data: { shop: { id: 'gid://shopify/Shop/123', field: publicValue === null ? null : value() } } },
        };
      const field = object(required(array(x.variables.metafields)[0]));
      if (strictCas && field.compareDigest !== (publicValue === null ? null : compareDigest()))
        return {
          status: 200,
          body: { data: { metafieldsSet: { userErrors: [{ code: 'STALE_OBJECT', field: [] }], metafields: [] } } },
        };
      publicValue = text(field.value);
      return { status: 200, body: { data: { metafieldsSet: { userErrors: [], metafields: [value()] } } } };
    },
  };
  // Stands in for the separate signer process: it alone holds a wrapping key and creates the
  // pending key; the owner flow receives only the public half.
  const signerRing = { currentKeyId: 'synthetic-wrap', keys: { 'synthetic-wrap': randomBytes(32) } };
  const provisioned: app.SignerProvisionRequest[] = [];
  const signer: SigningProvisionPorts['signer'] = {
    async provision(request) {
      provisioned.push(structuredClone(request));
      const created = await new app.SigningKeyLifecycle(store, signerRing).createPending({
        scope: request.scope,
        keyId: request.keyId,
        firstDay: request.firstDay,
        lastDay: request.lastDay,
      });
      const row = rows.find((candidate) => candidate.id === request.keyId);
      return {
        keyId: request.keyId,
        publicKeyFingerprint: created.publicKeyFingerprint,
        publicKeyHex: Buffer.from(row?.publicKey ?? []).toString('hex'),
      };
    },
  };
  const plan = {
    keyId: 7,
    firstDay: app.localDay(new Date(initial), 'Asia/Tokyo').ordinal,
    lastDay: app.localDay(new Date(initial), 'Asia/Tokyo').ordinal + 2,
  };
  const journal = await reserveSigningProvisionRun(join(directory, 'run'), plan);
  const lifecycle = new app.SigningKeyLifecycle(store, signerRing);
  const ports: SigningProvisionPorts = {
    app,
    core,
    identity,
    runtimeIdentity: acceptedRuntimeIdentity,
    releaseProfile: PRODUCTION.name,
    signer,
    bindProvider: () => ({
      admin: createPublicationAdminAdapter({ transport }),
      observeFunctions: async () => ({
        transform: 'present',
        validation: 'present',
        runtimeIdentity: 'unverifiable',
        readiness: 'unknown',
        observation: observed,
      }),
    }),
    journal,
    now: () => new Date(current),
  };
  return {
    plan,
    provisioned,
    setReleaseReader: (read: typeof releaseRead) => {
      releaseRead = read;
    },
    ports,
    rows,
    scope,
    requests,
    transport,
    identity,
    record,
    directory,
    lifecycle,
    observed,
    clock: (value: number) => {
      current = value;
    },
    publicValue: () => publicValue,
    strictCompareAndSet: () => {
      strictCas = true;
    },
    setPublicValue: (value: string | null) => {
      publicValue = value;
    },
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}
