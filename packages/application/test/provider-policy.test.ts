import { readFileSync } from 'node:fs';
import { type StoreSwitches, SWITCHABLE_FEATURES } from '@insignia/contracts';
import { expect, test } from 'vitest';
import {
  bindProviderSubscription,
  decideFeature,
  type EntitlementPolicyConfig,
  type FeatureReason,
  grantedAccess,
  PLAN_FEATURES,
  plansWith,
  projectEntitlement,
  sharePlace,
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
const byPlan: StoreSwitches = {
  shopId: 'store-36',
  testStore: false,
  developmentStore: false,
  audiences: {},
  paused: [],
  exceptions: {},
};
const context = (now: Date, switches = byPlan) => ({
  switches,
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
      includedProducts: 2,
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

test('an annual plan grants the same features during its trial and its twelve-month cycle', () => {
  for (const period of [
    { trialEndsAt: '2026-10-13T12:00:00.000Z', currentBillingCycle: null },
    { currentBillingCycle: { startTime: '2026-09-01T00:00:00.000Z', endTime: '2027-09-01T00:00:00.000Z' } },
  ]) {
    expect(projectEntitlement(snapshot({ billingPeriod: 'ANNUAL', ...period }), recurring, context(at))).toMatchObject({
      recognizedPolicyId: 'flat-only',
      features: ['quote', 'advanced-art'],
      qualifyingUsageDisposition: 'NOT_METERED',
    });
  }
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
    const malformed = {
      ...recurring,
      plans: recurring.plans.map((plan) => ({ ...plan, ...fields })),
    } as unknown as EntitlementPolicyConfig;
    expect(() => projectEntitlement(snapshot({ items: [flat('plan.flat-only')] }), malformed, context(at))).toThrow(
      'Invalid entitlement policy configuration',
    );
  }
  const unmarked = { planHandle: 'plan.flat-only', policyId: 'flat-only', features: [], includedProducts: 2 };
  expect(() =>
    projectEntitlement(
      snapshot({ items: [flat('plan.flat-only')] }),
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
  expect(projectEntitlement(snapshot(), recurring, other)).toMatchObject({
    freshness: 'stale',
    recognizedPolicyId: null,
    features: [],
    qualifyingUsageDisposition: 'DENY',
  });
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
  const hybrid = {
    ...recurring,
    plans: [
      { planHandle: 'plan.flat-only', policyId: 'old', features: [], usageHandle: 'meter.orders', includedUsage: 100 },
    ],
  } as unknown as EntitlementPolicyConfig;
  expect(() => projectEntitlement(snapshot(), hybrid, context(at))).toThrow('Invalid entitlement policy configuration');
});

test('#1332: every plan names its number of products, or that it has no limit', () => {
  const [plan] = recurring.plans;
  if (!plan) throw new Error('plan required');
  const project = (fields: Partial<typeof plan>, source = snapshot({ items: [flat('plan.flat-only')] })) =>
    projectEntitlement(source, { ...recurring, plans: [{ ...plan, ...fields }] }, context(at)).includedProducts;
  expect(project({})).toBe(2);
  expect(project({ includedProducts: undefined, features: ['m5.unlimited-products'] })).toBeNull();
  expect(project({ includedProducts: 25, name: 'Insignia Twenty-five', monthlyAmount: '19.99' })).toBe(25);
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
    { includedProducts: undefined },
    { includedProducts: undefined, features: ['m5.one-product'] },
    { includedProducts: 3, features: ['m5.unlimited-products'] },
    { name: '' },
    { monthlyAmount: '49' },
    { monthlyAmount: 49.99 },
  ])
    expect(() => project(fields as unknown as Partial<typeof plan>), JSON.stringify(fields)).toThrow(
      'Invalid entitlement policy configuration',
    );
});

const plans = (['free', 'standard', 'pro'] as const).map((name) => ({
  billing: 'recurring-only' as const,
  planHandle: name,
  policyId: name,
  features: [
    'm5.configure',
    ...(name === 'pro' ? ['m5.logo-later', 'm5.production-tools'] : []),
    ...(name === 'free' ? [] : ['m5.unlimited-products']),
  ],
  ...(name === 'free' && { includedProducts: 1 }),
}));
const policy: EntitlementPolicyConfig = { ...recurring, plans };
const exception = (allowed: boolean, endsAt: string | null = null) => ({ allowed, places: null, endsAt });
const access = (plan: (typeof plans)[number]['planHandle'], switches: Partial<StoreSwitches>, overrides = {}) =>
  projectEntitlement(snapshot({ items: [flat(plan)], ...overrides }), policy, context(at, { ...byPlan, ...switches }));
const has = (feature: string, ...input: Parameters<typeof access>) => access(...input).features.includes(feature);

test('without a switch the plan decides, and copying a setup goes with the batch tools', () => {
  expect([...access('pro', {}).features].sort()).toEqual([
    'm5.configure',
    'm5.copy-setup',
    'm5.logo-later',
    'm5.production-tools',
    'm5.unlimited-products',
  ]);
  expect(access('free', {}).features).toEqual(['m5.configure']);
});

test.each([
  // plan, who gets it, test store, the store's exception, result
  ['standard', undefined, false, undefined, false],
  ['standard', 'plan', true, undefined, false],
  ['standard', 'test_stores', false, undefined, false],
  ['standard', 'test_stores', true, undefined, true],
  ['pro', 'test_stores', false, undefined, true],
  ['standard', 'everyone', false, undefined, true],
  ['standard', undefined, false, true, true],
  ['pro', undefined, false, false, false],
  ['pro', 'everyone', true, false, false],
  ['standard', 'test_stores', false, true, true],
] as const)('%s, setting %s, test store %s, exception %s: %s', (plan, audience, testStore, allowed, result) => {
  for (const feature of ['m5.logo-later', 'm5.copy-setup', 'm5.production-tools'] as const) {
    const switches: StoreSwitches = {
      ...byPlan,
      testStore,
      audiences: audience ? { [feature]: audience } : {},
      exceptions: allowed === undefined ? {} : { [feature]: exception(allowed) },
    };
    expect(has(feature, plan, switches), feature).toBe(result);
  }
});

test('every store has a fixed place per feature, which decides whether a share reaches it', () => {
  // Another calculation takes the feature from stores that have it now.
  const features = ['m5.logo-later', 'm5.copy-setup', 'm5.production-tools'] as const;
  expect(features.map((feature) => sharePlace(feature, 'store-36'))).toEqual([10, 89, 45]);
  const stores = Array.from({ length: 1000 }, (_, at) => `store-${at}`);
  const reached = (share: number) =>
    stores.filter((shopId) => has('m5.logo-later', 'free', { shopId, audiences: { 'm5.logo-later': share } }));
  const [ten, quarter] = [reached(10), reached(25)];
  expect(ten.filter((shopId) => !quarter.includes(shopId))).toEqual([]);
  for (const [found, about] of [
    [ten, 100],
    [quarter, 250],
  ] as const)
    expect(Math.abs(found.length - about)).toBeLessThan(40);
});

const [on, off, open] = [true, false, null];
const ended = exception(true, at.toISOString());
const paused: Partial<StoreSwitches> = { paused: ['m5.logo-later'] };
// The place of this store for this feature is 10.
test.each<[string, Parameters<typeof decideFeature>[0], Partial<StoreSwitches>, boolean | null, FeatureReason]>([
  ['above its place', { features: [] }, { audiences: { 'm5.logo-later': 11 } }, on, 'share'],
  ['at its place', { features: [] }, { audiences: { 'm5.logo-later': 10 } }, off, 'none'],
  ['a share of another feature', { features: [] }, { audiences: { 'm5.copy-setup': 99 } }, off, 'none'],
  ['in the plan', { features: ['m5.logo-later'] }, { audiences: { 'm5.logo-later': 11 } }, on, 'plan'],
  [
    'given',
    { features: [] },
    { audiences: { 'm5.logo-later': 11 }, exceptions: { 'm5.logo-later': exception(true) } },
    on,
    'given',
  ],
  [
    'taken',
    { features: ['m5.logo-later'] },
    { audiences: { 'm5.logo-later': 11 }, exceptions: { 'm5.logo-later': exception(false) } },
    off,
    'taken',
  ],
  [
    'given until now',
    { features: [] },
    { audiences: { 'm5.logo-later': 11 }, exceptions: { 'm5.logo-later': ended } },
    on,
    'share',
  ],
  [
    'our test store, above',
    { features: [] },
    { testStore: true, developmentStore: true, audiences: { 'm5.logo-later': 1 } },
    on,
    'test_stores',
  ],
  [
    'a development store, below',
    { features: [] },
    { developmentStore: true, audiences: { 'm5.logo-later': 99 } },
    off,
    'none',
  ],
  [
    'a development store of everyone',
    { features: [] },
    { developmentStore: true, audiences: { 'm5.logo-later': 'everyone' } },
    on,
    'everyone',
  ],
  [
    'no plan',
    'none',
    { testStore: true, audiences: { 'm5.logo-later': 'everyone' }, exceptions: { 'm5.logo-later': exception(true) } },
    off,
    'none',
  ],
  ['paused, for everyone', { features: [] }, { ...paused, audiences: { 'm5.logo-later': 'everyone' } }, off, 'paused'],
  ['paused, given', { features: [] }, { ...paused, exceptions: { 'm5.logo-later': exception(true) } }, off, 'paused'],
  ['paused, for nobody', { features: [] }, paused, off, 'none'],
  ['paused, below its place', { features: [] }, { ...paused, audiences: { 'm5.logo-later': 10 } }, off, 'none'],
  ['paused, in the plan', { features: ['m5.logo-later'] }, paused, on, 'plan'],
  [
    'paused, in the plan and given',
    { features: ['m5.logo-later'] },
    { ...paused, exceptions: { 'm5.logo-later': exception(true) } },
    on,
    'plan',
  ],
  [
    'paused, in the plan and taken',
    { features: ['m5.logo-later'] },
    { ...paused, exceptions: { 'm5.logo-later': exception(false) } },
    off,
    'taken',
  ],
  ['paused, unknown plan', null, { ...paused, exceptions: { 'm5.logo-later': exception(true) } }, open, 'plan-unknown'],
  [
    'another feature paused',
    { features: [] },
    { paused: ['m5.copy-setup'], audiences: { 'm5.logo-later': 'everyone' } },
    on,
    'everyone',
  ],
  ['unknown plan, everyone', null, { audiences: { 'm5.logo-later': 'everyone' } }, open, 'plan-unknown'],
  ['unknown plan, given', null, { exceptions: { 'm5.logo-later': exception(true) } }, open, 'plan-unknown'],
  ['unknown plan, taken', null, { exceptions: { 'm5.logo-later': exception(false) } }, off, 'taken'],
])('%s', (_, plan, switches, allowed, reason) => {
  expect(decideFeature(plan, { ...byPlan, ...switches }, 'm5.logo-later', at)).toEqual({ allowed, reason });
});

test('an exception for one feature leaves the others and the plan itself alone', () => {
  const given = access('free', { exceptions: { 'm5.logo-later': exception(true) } });
  expect(given).toMatchObject({ recognizedPolicyId: 'free', includedProducts: 1 });
  expect([...given.features].sort()).toEqual(['m5.configure', 'm5.logo-later']);
  const taken = access('pro', { exceptions: { 'm5.production-tools': exception(false) } });
  expect([...taken.features].sort()).toEqual([
    'm5.configure',
    'm5.copy-setup',
    'm5.logo-later',
    'm5.unlimited-products',
  ]);
});

test('an exception counts until its end, and then the setting and the plan decide again', () => {
  const until = (allowed: boolean, endsAt: string) => ({ exceptions: { 'm5.logo-later': exception(allowed, endsAt) } });
  expect(has('m5.logo-later', 'free', until(true, new Date(+at + 1).toISOString()))).toBe(true);
  expect(has('m5.logo-later', 'free', until(true, at.toISOString()))).toBe(false);
  expect(has('m5.logo-later', 'pro', until(false, new Date(+at + 1).toISOString()))).toBe(false);
  expect(has('m5.logo-later', 'pro', until(false, at.toISOString()))).toBe(true);
});

test("a store's own number of products replaces the plan's, up or down, until its end", () => {
  const places = (plan: Parameters<typeof access>[0], value: number | null, endsAt: string | null = null) =>
    access(plan, { exceptions: { 'included-products': { allowed: true, places: value, endsAt } } }).includedProducts;
  expect(places('free', 5)).toBe(5);
  expect(places('free', null)).toBeNull();
  expect(places('standard', 2)).toBe(2);
  expect(places('free', 5, at.toISOString())).toBe(1);
  expect(places('standard', 2, at.toISOString())).toBeNull();
});

test('no switch gives anything without a current, recognized subscription', () => {
  const everything: Partial<StoreSwitches> = {
    testStore: true,
    audiences: { 'm5.logo-later': 'everyone', 'm5.copy-setup': 'test_stores' },
    exceptions: {
      'm5.production-tools': exception(true),
      'included-products': { allowed: true, places: 50, endsAt: null },
    },
  };
  for (const overrides of [
    { active: false },
    { items: [flat('unknown')] },
    { observedAt: '2026-09-29T11:58:00.000Z' },
    { currentBillingCycle: { startTime: '2026-08-01T00:00:00.000Z', endTime: '2026-09-01T00:00:00.000Z' } },
    { installationGeneration: '8' },
  ])
    expect(access('pro', everything, overrides)).toMatchObject({
      features: [],
      includedProducts: null,
      qualifyingUsageDisposition: 'DENY',
    });
});

test('what a coming plan will give follows the same switches at the day it starts', () => {
  const free = plans[0]!;
  const switches: StoreSwitches = {
    ...byPlan,
    exceptions: { 'included-products': { allowed: true, places: 5, endsAt: '2026-10-01T00:00:00.000Z' } },
  };
  expect(grantedAccess(free, switches, at).includedProducts).toBe(5);
  expect(grantedAccess(free, switches, new Date('2026-10-01T00:00:00.000Z')).includedProducts).toBe(1);
});

test('the stored name of a plan gives the features of the deployed mapping', () => {
  const mapping = JSON.parse(
    readFileSync(
      new URL('../../../deployment/m8-journey/monthly-plan-entitlement-policy-candidate.json', import.meta.url),
      'utf8',
    ),
  ) as EntitlementPolicyConfig;
  const switchable = (features: readonly string[]) =>
    grantedAccess({ features }, byPlan, at).features.filter((feature) =>
      SWITCHABLE_FEATURES.some((one) => one === feature),
    );
  for (const plan of ['free', 'standard', 'pro'] as const)
    expect(switchable(PLAN_FEATURES[plan]), plan).toEqual(
      switchable(mapping.plans.find(({ policyId }) => policyId === `monthly-${plan}`)!.features),
    );
  for (const feature of SWITCHABLE_FEATURES) expect(plansWith(feature)).toEqual(['pro']);
});
