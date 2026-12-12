import assert from 'node:assert/strict';
import type { AdminServices } from '../../../src/server/admin/contracts.js';
import { createMerchantConfigService } from '../../../src/server/merchant-config.ts';
export function required<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined, 'Required fixture value missing');
  return value;
}
export function record(value: unknown): Record<string, unknown> {
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    input !== null && typeof input === 'object' && !Array.isArray(input);
  assert.ok(isRecord(value));
  return value;
}
export function jsonRecord(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  return record(value);
}
export const unexpected = (): never => {
  throw new Error('Unexpected fixture boundary');
};
type AdminOverrides = Omit<Partial<AdminServices>, 'catalog' | 'configs' | 'methods'> & {
  catalog?: Partial<AdminServices['catalog']>;
  configs?: Partial<AdminServices['configs']>;
  methods?: Partial<NonNullable<AdminServices['methods']>>;
};
export function adminServices(overrides: AdminOverrides = {}): AdminServices {
  const services: AdminServices = {
    appOrigin: 'https://app.example',
    authenticate: unexpected,
    ...overrides,
    methods: overrides.methods
      ? { list: unexpected, create: unexpected, rename: unexpected, delete: unexpected, ...overrides.methods }
      : undefined,
    catalog: {
      list: unexpected,
      get: unexpected,
      // Save and create read the product's identity with the shop currency (#713); by default it follows `get`.
      identity: async (actor, productId) => {
        const found = await services.catalog.get(actor, productId);
        return { product: found ? { id: found.id } : null, shopCurrency: 'USD' };
      },
      ...overrides.catalog,
    },
    configs: {
      read: unexpected,
      create: unexpected,
      save: unexpected,
      publish: unexpected,
      ...overrides.configs,
    },
  };
  return services;
}
export function adminActor(
  overrides: Partial<import('../../../src/server/admin/contracts.js').AdminActor> = {},
): import('../../../src/server/admin/contracts.js').AdminActor {
  return {
    shop: 'synthetic.myshopify.com',
    shopId: 'gid://shopify/Shop/1',
    installationId: 'installation-1',
    tenantShopId: 'tenant',
    installationGeneration: '1',
    staffId: 'staff',
    sessionId: 'session',
    expiresAtMs: Date.now() + 60000,
    canRead: true,
    canEdit: true,
    ...overrides,
  };
}
export function calendarCandidate(
  scope: import('@insignia/application').FunctionArtifactScope,
): import('@insignia/application').ActivationCandidate {
  const keyScope = {
    shopId: scope.shopId,
    installationGeneration: scope.installationGeneration,
    authorizationGeneration: '11111111-1111-4111-8111-111111111111',
    authorizationEpoch: 0,
  };
  return {
    shopId: scope.shopId,
    configId: 'synthetic-config',
    operationId: 'synthetic-operation',
    revisionId: 'synthetic-revision',
    revisionHash: 'a'.repeat(64),
    operationSequence: '1',
    scope: keyScope,
    availabilityScope: { ...scope, shopifyShopId: 'gid://shopify/Shop/1' },
    productId: 'gid://shopify/Product/1',
    mode: 'optional',
    prior: null,
    phase: 'prepared',
    status: 'prepared',
    desiredProjection: {},
    desiredProjectionDigest: 'b'.repeat(64),
    observedProjectionDigest: null,
    publicConfig: { value: '{}', digest: 'c'.repeat(64), scope: keyScope, keys: [], closedDestroyed: [] },
    selectedKeyId: 7,
    state: { kind: 'WAITING_RELEASE', hold: null, evidenceDigest: null },
  };
}
export function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}
export function text(value: unknown): string {
  assert.ok(typeof value === 'string');
  return value;
}
export function number(value: unknown): number {
  assert.ok(typeof value === 'number' && Number.isFinite(value));
  return value;
}
export function configRecord(
  overrides: Partial<import('@insignia/database').ConfigRecord> = {},
): import('@insignia/database').ConfigRecord {
  return {
    shopId: 'shop-1',
    configId: 'config-1',
    externalProductId: '555',
    draftSchemaVersion: 'm3-config-draft-v1',
    draftValue: {},
    draftVersion: '2',
    effectiveRevisionId: null,
    effectiveOperationId: null,
    publicationSequence: '0',
    ...overrides,
  };
}
export function revisionRecord(
  overrides: Partial<import('@insignia/database').RevisionRecord> = {},
): import('@insignia/database').RevisionRecord {
  return {
    shopId: 'shop-1',
    configId: 'config-1',
    revisionId: 'synthetic-revision',
    schemaVersion: 'm2-published-config-v1',
    publishedValue: {},
    contentHash: 'a'.repeat(64),
    createdAt: new Date('2026-10-01T12:00:00Z'),
    ...overrides,
  };
}
// Deliberately invalid opaque handle, confined to mocked repositories for service ordering tests.
// Actual PostgreSQL cases use core.transactions.run; this token must never enter a real adapter.
export const fixtureTransaction = Object.freeze({}) as import('@insignia/database').DurableTransaction;
type MerchantConfigInput = Parameters<typeof createMerchantConfigService>[0];
/** Production always provides `catalog.identity` and `readEligibility`. A fixture that models only a full
 * product read and one eligibility decision gets both derived from those, so the service runs its
 * production path: identity is the product read then the currency read, and the split eligibility read
 * decides with the fixture's `eligibility` when the read asks for it. */
function productionReads(
  input: Omit<MerchantConfigInput, 'catalog' | 'readEligibility'> & {
    catalog: Omit<MerchantConfigInput['catalog'], 'identity'> &
      Partial<Pick<MerchantConfigInput['catalog'], 'identity'>>;
    readEligibility?: MerchantConfigInput['readEligibility'];
  },
): MerchantConfigInput {
  const { catalog } = input;
  return {
    ...input,
    catalog: {
      ...catalog,
      identity:
        catalog.identity ??
        (async (actor, productId) => {
          const found = await catalog.get(actor, productId);
          if (!found || found.id !== productId) return { product: null, shopCurrency: '' };
          return { product: { id: found.id }, shopCurrency: await catalog.shopCurrency(actor) };
        }),
    },
    readEligibility:
      input.readEligibility ?? (async (actor) => (draft, productId) => input.eligibility(actor, draft, productId)),
  };
}
/** `createMerchantConfigService` for a fixture without `catalog.identity` or `readEligibility`: see `productionReads`. */
export function createProductionConfigService(input: Parameters<typeof productionReads>[0]) {
  return createMerchantConfigService(productionReads(input));
}
