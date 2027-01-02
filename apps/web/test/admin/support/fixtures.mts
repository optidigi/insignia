import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  type AdminAuthenticationOptions,
  createAdminGrantAuthenticator,
  type OnlineAdminGrant,
} from '../../../src/server/admin/auth.ts';
import type { AdminServices } from '../../../src/server/admin/contracts.js';
import { createMerchantConfigService } from '../../../src/server/merchant-config.ts';
/** Web with the three plans: without a policy it has no billing. */
export const PLANS = {
  INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: readFileSync(
    new URL('../../../../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json', import.meta.url),
    'utf8',
  ),
};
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
export function createAdminAuthenticator<G extends OnlineAdminGrant>(
  ...args: Parameters<typeof createAdminGrantAuthenticator<G>>
) {
  const authenticate = createAdminGrantAuthenticator<G>(...args);
  return async (request: Request, options: AdminAuthenticationOptions = {}) =>
    (await authenticate(request, options))?.actor ?? null;
}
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
    methods: overrides.methods ? { delete: unexpected, ...overrides.methods } : undefined,
    catalog: {
      list: unexpected,
      get: unexpected,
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
// Opaque handle for mocked repositories only; it must never reach a real adapter.
export const fixtureTransaction = Object.freeze({}) as import('@insignia/database').DurableTransaction;
type MerchantConfigInput = Parameters<typeof createMerchantConfigService>[0];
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
export function createProductionConfigService(input: Parameters<typeof productionReads>[0]) {
  return createMerchantConfigService(productionReads(input));
}
