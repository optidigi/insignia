import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  type EntitlementPolicyConfig,
  type ProviderSubscriptionSnapshot,
  projectEntitlement,
} from '../src/entitlement/provider-policy.js';

const load = (path: string): EntitlementPolicyConfig =>
  JSON.parse(readFileSync(new URL(`../../../deployment/${path}`, import.meta.url), 'utf8'));
const candidate = load('m8-journey/standard-entitlement-policy-candidate.json');
const runtime = load('m5-runtime/entitlement-policy.json');
const now = new Date('2026-10-15T21:15:35.916Z');
const identity = {
  appId: 'gid://shopify/App/123',
  shopId: 'gid://shopify/Shop/105501393179',
  tenantShopId: 'synthetic-tenant',
  installationGeneration: '1',
};
const context = { ...identity, now };
function source(planHandle: string, trial = false): ProviderSubscriptionSnapshot {
  return {
    ...identity,
    schemaVersion: 'm4-active-subscription-v1',
    sourceApiVersion: '2026-07',
    observedAt: now.toISOString(),
    active: true,
    billingPeriod: 'EVERY_30_DAYS',
    cancelAtEndOfCycle: false,
    trialEndsAt: trial ? '2026-10-29T21:15:35.916Z' : null,
    currentBillingCycle: trial ? null : { startTime: '2026-09-28T16:53:01.000Z', endTime: '2026-10-28T16:53:01.000Z' },
    items: [{ handle: planHandle, price: { kind: 'flat', active: false }, usage: null }],
    pendingUpdate: null,
  };
}

test('current runtime policy equals the one recurring-only Standard candidate and rejects the selected old contract', () => {
  expect(runtime).toEqual(candidate);
  expect(candidate.plans).toHaveLength(1);
  expect(projectEntitlement(source('insignia-dev-zero-20260928'), candidate, context)).toMatchObject({
    recognizedPolicyId: null,
    features: [],
    qualifyingUsageDisposition: 'DENY',
    billableUsageAllowed: false,
  });
});

test('exact private Standard plan enables all released features without metered obligations in trial and paid cycles', () => {
  expect(projectEntitlement(source('insignia-standard', true), candidate, context)).toMatchObject({
    recognizedPolicyId: 'lean-v1-standard-all-features',
    trial: true,
    features: ['m5.configure', 'm5.required', 'm5.logo-later', 'm5.production-options', 'm5.pricing'],
    includedUsage: null,
    billableUsageAllowed: false,
    qualifyingUsageDisposition: 'NOT_METERED',
  });
  expect(projectEntitlement(source('insignia-standard'), candidate, context)).toMatchObject({
    recognizedPolicyId: 'lean-v1-standard-all-features',
    trial: false,
    qualifyingUsageDisposition: 'NOT_METERED',
  });
});

test('annual Standard uses the same features during trial and the current cycle', () => {
  const pendingUpdate: ProviderSubscriptionSnapshot['pendingUpdate'] = {
    billingPeriod: 'EVERY_30_DAYS',
    itemHandles: ['insignia-standard'],
  };
  for (const trial of [true, false]) {
    const annual: ProviderSubscriptionSnapshot = {
      ...source('insignia-standard', trial),
      billingPeriod: 'ANNUAL',
      currentBillingCycle: trial ? null : { startTime: '2026-10-01T00:00:00Z', endTime: '2027-10-01T00:00:00Z' },
      pendingUpdate,
    };
    expect(projectEntitlement(annual, candidate, context)).toMatchObject({
      recognizedPolicyId: 'lean-v1-standard-all-features',
      trial,
      features: ['m5.configure', 'm5.required', 'm5.logo-later', 'm5.production-options', 'm5.pricing'],
      billableUsageAllowed: false,
      qualifyingUsageDisposition: 'NOT_METERED',
      pendingProviderUpdate: pendingUpdate,
    });
    expect(projectEntitlement({ ...annual, items: source('other-plan').items }, candidate, context).features).toEqual(
      [],
    );
    expect(projectEntitlement(annual, candidate, { ...context, installationGeneration: '2' }).features).toEqual([]);
  }
});

test('candidate recognizes the plan for any shop with its own bound read', () => {
  const otherShop = { ...identity, shopId: 'gid://shopify/Shop/999', tenantShopId: 'other-tenant' };
  expect(
    projectEntitlement({ ...source('insignia-standard', true), ...otherShop }, candidate, {
      ...otherShop,
      now,
    }),
  ).toMatchObject({ recognizedPolicyId: 'lean-v1-standard-all-features', trial: true });
});

test('candidate keeps shop, generation, freshness and complete subscription membership fences', () => {
  const valid = source('insignia-standard', true);
  const cases: [ProviderSubscriptionSnapshot, typeof context][] = [
    [valid, { ...context, shopId: 'gid://shopify/Shop/999' }],
    [valid, { ...context, installationGeneration: '2' }],
    [valid, { ...context, now: new Date(now.getTime() + candidate.maxAgeMs + 1) }],
    [source('unrecognized-plan', true), context],
    [{ ...valid, items: [] }, context],
    [
      { ...valid, items: [...valid.items, { handle: 'extra', price: { kind: 'flat', active: true }, usage: null }] },
      context,
    ],
    [{ ...valid, trialEndsAt: '2026-10-15T21:15:35.000Z' }, context],
  ];
  for (const [input, scope] of cases)
    expect(projectEntitlement(input, candidate, scope)).toMatchObject({
      recognizedPolicyId: null,
      features: [],
      billableUsageAllowed: false,
      qualifyingUsageDisposition: 'DENY',
    });
});
