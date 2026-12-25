import { expect, test } from 'vitest';
import {
  bindProviderSubscription,
  type EntitlementPolicyConfig,
  projectEntitlement,
} from '../src/entitlement/provider-policy.js';

const observedAt = '2026-09-29T12:00:00.000Z';
const flat = (handle: string, active = true) => ({
  handle,
  price: { kind: 'flat' as const, active, currency: 'USD', amount: '0.00' },
  discount: null,
  usage: null,
});
const meter = (handle = 'meter.orders') => ({
  handle,
  price: {
    kind: 'tiered' as const,
    active: true,
    currency: 'USD',
    tiersMode: 'GRADUATED' as const,
    tiers: [
      { upTo: 10, amountPerUnit: '0.00', amount: '0.00' },
      { upTo: null, amountPerUnit: '0.25', amount: '0.00' },
    ],
  },
  discount: null,
  usage: { quantity: '4', cost: { amount: '0.00', currencyCode: 'USD' } },
});
const snapshot = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 'm4-active-subscription-v1' as const,
  sourceApiVersion: '2026-07' as const,
  appId: 'gid://shopify/App/123',
  shopId: 'gid://shopify/Shop/456',
  tenantShopId: 'tenant-shop-1',
  installationGeneration: '7',
  observedAt,
  active: true,
  billingPeriod: 'EVERY_30_DAYS' as const,
  cancelAtEndOfCycle: false,
  trialEndsAt: null,
  currentBillingCycle: { startTime: '2026-09-01T00:00:00.000Z', endTime: '2026-10-01T00:00:00.000Z' },
  items: [flat('plan.flat-only')],
  pendingUpdate: null,
  ...overrides,
});
const at = new Date('2026-09-29T12:00:30Z');
const context = (now: Date) => ({
  appId: 'gid://shopify/App/123',
  shopId: 'gid://shopify/Shop/456',
  tenantShopId: 'tenant-shop-1',
  installationGeneration: '7',
  now,
});

const recurring: EntitlementPolicyConfig = {
  policyVersion: 'synthetic-recurring-v1',
  maxAgeMs: 60000,
  plans: [
    {
      billing: 'recurring-only',
      planHandle: 'plan.flat-only',
      policyId: 'flat-only',
      features: ['quote', 'advanced-art'],
    },
  ],
};

test('explicit recurring-only current contract grants features without a usage obligation', () => {
  expect(projectEntitlement(snapshot({ items: [flat('plan.flat-only')] }), recurring, context(at))).toMatchObject({
    active: true,
    recognizedPolicyId: 'flat-only',
    trial: false,
    features: ['quote', 'advanced-art'],
    includedUsage: null,
    observedUsageQuantity: null,
    billableUsageAllowed: false,
    qualifyingUsageDisposition: 'NOT_METERED',
    freshness: 'fresh',
  });
});

test('a coherent retained expired trial uses only the current recurring cycle and preserves its actual history', () => {
  const source = snapshot({ trialEndsAt: '2026-09-01T00:00:00.000Z', items: [flat('plan.flat-only', false)] });
  expect(projectEntitlement(source, recurring, context(at))).toMatchObject({
    recognizedPolicyId: 'flat-only',
    trial: false,
    features: ['quote', 'advanced-art'],
    qualifyingUsageDisposition: 'NOT_METERED',
    billableUsageAllowed: false,
  });
  expect(source.trialEndsAt).toBe('2026-09-01T00:00:00.000Z');
  expect(
    projectEntitlement(
      { ...source, cancelAtEndOfCycle: true, pendingUpdate: { billingPeriod: 'ANNUAL', itemHandles: ['next-plan'] } },
      recurring,
      context(at),
    ),
  ).toMatchObject({
    recognizedPolicyId: 'flat-only',
    features: ['quote', 'advanced-art'],
    scheduledCancellation: true,
    pendingProviderUpdate: { itemHandles: ['next-plan'] },
    billableUsageAllowed: false,
  });
});

test('retained trial metadata cannot bypass transition ordering, scope, freshness or recurring-only policy', () => {
  for (const change of [
    { trialEndsAt: '2026-09-02T00:00:00.000Z' },
    { trialEndsAt: '2026-10-02T00:00:00.000Z' },
    { currentBillingCycle: { startTime: '2026-09-30T00:00:00.000Z', endTime: '2026-10-30T00:00:00.000Z' } },
    { currentBillingCycle: { startTime: '2026-09-29T12:00:15.000Z', endTime: '2026-10-29T00:00:00.000Z' } },
    { currentBillingCycle: { startTime: '2026-09-01T00:00:00.000Z', endTime: at.toISOString() } },
    { currentBillingCycle: null },
    { observedAt: '2026-09-29T11:58:00.000Z' },
    { installationGeneration: '8' },
    { shopId: 'gid://shopify/Shop/999' },
    { active: false },
    { billingPeriod: null },
    { items: [flat('unknown')] },
    { items: [flat('plan.flat-only'), meter()] },
    { items: [{ ...flat('plan.flat-only'), usage: { quantity: '0' } }] },
  ]) {
    const source = snapshot({ trialEndsAt: '2026-09-01T00:00:00.000Z', ...change });
    const result = projectEntitlement(source, recurring, context(at));
    expect(result.features).toEqual([]);
    expect(result.qualifyingUsageDisposition).toBe('DENY');
    expect(result.billableUsageAllowed).toBe(false);
  }
});

test('recurring-only live trial uses the provider boundary without an allowance or later usage charge', () => {
  const result = projectEntitlement(
    snapshot({
      items: [flat('plan.flat-only', false)],
      trialEndsAt: '2026-09-29T12:01:00.000Z',
      currentBillingCycle: null,
      cancelAtEndOfCycle: true,
    }),
    recurring,
    context(at),
  );
  expect(result).toMatchObject({
    recognizedPolicyId: 'flat-only',
    trial: true,
    features: ['quote', 'advanced-art'],
    includedUsage: null,
    observedUsageQuantity: null,
    billableUsageAllowed: false,
    qualifyingUsageDisposition: 'NOT_METERED',
    scheduledCancellation: true,
  });
  expect(
    projectEntitlement(snapshot({ items: [flat('plan.flat-only')] }), recurring, context(at))
      .qualifyingUsageDisposition,
  ).toBe('NOT_METERED');
});

test('recurring-only admission rejects extra or missing provider items, usage, foreign identity and unsupported time windows', () => {
  for (const overrides of [
    { items: [] },
    { items: [flat('plan.flat-only'), meter()] },
    { items: [flat('plan.flat-only'), flat('extra')] },
    { items: [flat('plan.flat-only'), flat('plan.flat-only')] },
    { items: [{ ...meter('plan.flat-only'), usage: null }] },
    { items: [{ ...flat('plan.flat-only'), usage: { quantity: '1' } }] },
    { items: [flat('other-plan')] },
    { appId: 'gid://shopify/App/999' },
    { shopId: 'gid://shopify/Shop/999' },
    { tenantShopId: 'foreign' },
    { installationGeneration: '8' },
    { observedAt: '2026-09-29T11:59:00Z' },
    { observedAt: '2026-09-29T12:01:00Z' },
    { active: false },
    { billingPeriod: null },
    { trialEndsAt: '2026-09-29T12:00:30Z', currentBillingCycle: null },
    { trialEndsAt: '2026-09-30T00:00:00Z' },
    { currentBillingCycle: { startTime: '2026-09-30T00:00:00Z', endTime: '2026-10-01T00:00:00Z' } },
    { currentBillingCycle: { startTime: '2026-09-01T00:00:00Z', endTime: '2026-09-29T12:00:30Z' } },
  ]) {
    expect(
      projectEntitlement(snapshot({ items: [flat('plan.flat-only')], ...overrides }), recurring, context(at)),
    ).toMatchObject({
      recognizedPolicyId: null,
      features: [],
      includedUsage: null,
      observedUsageQuantity: null,
      billableUsageAllowed: false,
      qualifyingUsageDisposition: 'DENY',
    });
  }
});

test('recurring-only policy cannot mix historical meter or allowance fields or silently infer billing mode', () => {
  for (const fields of [
    { usageHandle: 'meter.orders' },
    { includedUsage: 100 },
    { usageHandle: undefined },
    { includedUsage: undefined },
    { billing: 'unknown' },
    { billing: undefined },
  ]) {
    // Invalid external policy data intentionally crosses the typed boundary to verify runtime rejection.
    const malformed = {
      ...recurring,
      plans: recurring.plans.map((plan) => ({ ...plan, ...fields })),
    } as unknown as EntitlementPolicyConfig;
    expect(() => projectEntitlement(snapshot({ items: [flat('plan.flat-only')] }), malformed, context(at))).toThrow(
      'Invalid entitlement policy configuration',
    );
  }
  const unmarked = { planHandle: 'plan.flat-only', policyId: 'flat-only', features: ['quote', 'advanced-art'] };
  expect(() =>
    projectEntitlement(
      snapshot({ items: [flat('plan.flat-only')] }),
      // Missing billing mode is deliberate malformed external configuration.
      { ...recurring, plans: [unmarked] } as unknown as EntitlementPolicyConfig,
      context(at),
    ),
  ).toThrow('Invalid entitlement policy configuration');
});

test('binds provider read only after M3 verifies exact active tenant, provider Shop ID and generation', async () => {
  const { tenantShopId: _tenant, installationGeneration: _generation, ...raw } = snapshot();
  const tenants = {
    getActiveProviderScope: async () => ({
      shopId: 'tenant-shop-1',
      shopDomain: 'fixture.myshopify.com',
      externalInstallationId: null,
      shopifyShopId: '456',
      installationGeneration: '7',
    }),
  };
  await expect(bindProviderSubscription(raw, context(at), tenants)).resolves.toMatchObject({
    tenantShopId: 'tenant-shop-1',
    installationGeneration: '7',
  });
  await expect(
    bindProviderSubscription(raw, { ...context(at), shopId: 'gid://shopify/Shop/999' }, tenants),
  ).rejects.toThrow(/identity/);
  await expect(bindProviderSubscription(raw, { ...context(at), tenantShopId: 'other' }, tenants)).rejects.toThrow(
    /identity/,
  );
  await expect(
    bindProviderSubscription(raw, context(at), { getActiveProviderScope: async () => null }),
  ).rejects.toThrow(/identity/);
});
test('a plan entry cannot carry a shop restriction; recognition applies to every shop on the plan', () => {
  for (const shopId of ['gid://shopify/Shop/456', undefined, '']) {
    // Invalid external policy data intentionally crosses the typed boundary to verify runtime rejection.
    const restricted = {
      ...recurring,
      plans: recurring.plans.map((plan) => ({ ...plan, shopId })),
    } as unknown as EntitlementPolicyConfig;
    expect(() => projectEntitlement(snapshot(), restricted, context(at))).toThrow(
      'Invalid entitlement policy configuration',
    );
  }
});

test('scheduled cancellation retains current access until its actual provider boundary; pending changes grant nothing', () => {
  const source = snapshot({
    cancelAtEndOfCycle: true,
    pendingUpdate: { billingPeriod: 'ANNUAL', itemHandles: ['unknown'] },
  });
  expect(projectEntitlement(source, recurring, context(at))).toMatchObject({
    recognizedPolicyId: 'flat-only',
    features: ['quote', 'advanced-art'],
    scheduledCancellation: true,
    pendingProviderUpdate: { itemHandles: ['unknown'] },
    qualifyingUsageDisposition: 'NOT_METERED',
  });
  expect(projectEntitlement({ ...source, active: false }, recurring, context(at)).features).toEqual([]);
  expect(projectEntitlement(source, recurring, context(new Date('2026-09-29T12:02:00Z'))).freshness).toBe('stale');
  expect(projectEntitlement(null, recurring, context(at))).toMatchObject({ freshness: 'missing', features: [] });
});

test('a caller may accept an older answer, within its own limit and the paid period only', () => {
  const older = (now: string, overrides = {}) =>
    projectEntitlement(snapshot(overrides), recurring, { ...context(new Date(now)), maxAgeMs: 86_400_000 });
  const observed = Date.parse(snapshot().observedAt);
  const limit = new Date(observed + 86_400_000).toISOString();
  expect(older(limit)).toMatchObject({ freshness: 'fresh', recognizedPolicyId: 'flat-only' });
  expect(older(new Date(observed + 86_400_001).toISOString())).toMatchObject({ freshness: 'stale', features: [] });
  const ended = { currentBillingCycle: { startTime: '2026-09-01T00:00:00.000Z', endTime: '2026-09-29T18:00:00.000Z' } };
  expect(older('2026-09-29T17:59:59Z', ended).recognizedPolicyId).toBe('flat-only');
  expect(older('2026-09-29T18:00:00Z', ended).recognizedPolicyId).toBeNull();
  expect(older(limit, { active: false }).features).toEqual([]);
  expect(older(limit, { installationGeneration: '8' }).features).toEqual([]);
});

test('another shop needs its own bound read of the plan and reauthorization requires a fresh bound read', () => {
  const other = { ...context(at), shopId: 'gid://shopify/Shop/999', tenantShopId: 'tenant-2' };
  // This shop's read never grants another shop anything.
  expect(projectEntitlement(snapshot(), recurring, other)).toMatchObject({
    freshness: 'stale',
    recognizedPolicyId: null,
    features: [],
    qualifyingUsageDisposition: 'DENY',
  });
  // The other shop's own current subscription to the same plan is recognized.
  expect(
    projectEntitlement(snapshot({ shopId: other.shopId, tenantShopId: other.tenantShopId }), recurring, other),
  ).toMatchObject({ freshness: 'fresh', recognizedPolicyId: 'flat-only', features: ['quote', 'advanced-art'] });
  expect(projectEntitlement(snapshot(), recurring, { ...context(at), installationGeneration: '8' }).features).toEqual(
    [],
  );
  expect(
    projectEntitlement(snapshot({ installationGeneration: '8' }), recurring, {
      ...context(at),
      installationGeneration: '8',
    }).features,
  ).toEqual(['quote', 'advanced-art']);
});

test('Lean V1 rejects a configured hybrid plan instead of preserving a metered compatibility branch', () => {
  // Excluded historical hybrid configuration must fail runtime admission.
  const hybrid = {
    ...recurring,
    plans: [
      { planHandle: 'plan.flat-only', policyId: 'old', features: [], usageHandle: 'meter.orders', includedUsage: 100 },
    ],
  } as unknown as EntitlementPolicyConfig;
  expect(() => projectEntitlement(snapshot(), hybrid, context(at))).toThrow('Invalid entitlement policy configuration');
});

test('#1332: the number of products comes from the plan setting, and an older setting for Free still means one', () => {
  const [plan] = recurring.plans;
  if (!plan) throw new Error('plan required');
  const project = (fields: Partial<typeof plan>, source = snapshot({ items: [flat('plan.flat-only')] })) =>
    projectEntitlement(source, { ...recurring, plans: [{ ...plan, ...fields }] }, context(at)).includedProducts;
  expect(project({})).toBeNull();
  expect(project({ includedProducts: 25, name: 'Insignia Twenty-five', monthlyAmount: '19.99' })).toBe(25);
  expect(project({ features: ['m5.one-product'] })).toBe(1);
  expect(project({ features: ['m5.one-product'], includedProducts: 1 })).toBe(1);
  // A price of zero is no limit.
  expect(project({ monthlyAmount: '0.00' })).toBeNull();
  // Without a current answer nothing is granted, so there is no number either.
  const stale = projectEntitlement(
    snapshot({ items: [flat('plan.flat-only')], observedAt: '2026-09-29T11:58:00.000Z' }),
    { ...recurring, plans: [{ ...plan, includedProducts: 3 }] },
    context(at),
  );
  expect(stale).toMatchObject({ includedProducts: null, qualifyingUsageDisposition: 'DENY', features: [] });
  for (const fields of [
    { includedProducts: 0 },
    { includedProducts: 1.5 },
    { includedProducts: 1001 },
    { includedProducts: '3' },
    { includedProducts: null },
    // An older server would sell one product where this one sells three.
    { includedProducts: 3, features: ['m5.one-product'] },
    { name: '' },
    { monthlyAmount: '49' },
    { monthlyAmount: 49.99 },
  ])
    expect(() => project(fields as unknown as Partial<typeof plan>), JSON.stringify(fields)).toThrow(
      'Invalid entitlement policy configuration',
    );
});
