import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntitlementProjection } from '@insignia/application';
import { publicationFeatures } from '../../src/server/admin/publication-features.ts';

const rules = {
  base: 'm5.configure',
  required: 'm5.required',
  logoLater: 'm5.logo-later',
  options: 'm5.production-options',
  pricing: 'm5.pricing',
};
const standard = ['m5.configure', 'm5.required', 'm5.production-options', 'm5.pricing'];
const entitlement = (features: string[], extra: Partial<EntitlementProjection> = {}) =>
  ({
    freshness: 'fresh',
    active: true,
    recognizedPolicyId: 'monthly-standard',
    qualifyingUsageDisposition: 'NOT_METERED',
    features,
    ...extra,
  }) as EntitlementProjection;
const draft = (
  logoLater: boolean,
  extra: { mode?: 'required' | 'optional'; productionOptions?: { id: string; allowedValueIds: string[] }[] } = {},
) => ({
  mode: extra.mode ?? 'optional',
  placements: [{ logoLaterAllowed: logoLater }],
  productionOptions: extra.productionOptions ?? [],
  pricingRules: [] as never[],
});

test('a plan without artwork after checkout names that setting when it is the only thing missing', () => {
  for (const features of [standard, [...standard, 'm5.one-product']])
    assert.deepEqual(publicationFeatures(entitlement(features), rules, draft(true)), {
      allowed: false,
      code: 'LOGO_LATER_PLAN_REQUIRED',
      reason:
        'Orders without artwork need Insignia Pro. Turn off ‘Allow orders without artwork’ for this product, or upgrade, then publish again.',
    });
});

test('Pro, or the setting off, passes the feature check', () => {
  assert.deepEqual(publicationFeatures(entitlement([...standard, 'm5.logo-later']), rules, draft(true)), {
    allowed: true,
  });
  assert.deepEqual(publicationFeatures(entitlement(standard), rules, draft(false)), { allowed: true });
});

test('anything else stays the generic plan refusal', () => {
  const generic = {
    allowed: false,
    code: 'PLAN_FEATURE_REQUIRED',
    reason: 'Current subscription does not grant every configured feature',
  };
  // Another feature missing too: turning the setting off would not be enough.
  assert.deepEqual(
    publicationFeatures(
      entitlement(['m5.configure', 'm5.pricing']),
      rules,
      draft(true, { productionOptions: [{ id: 'finish', allowedValueIds: [] }] }),
    ),
    generic,
  );
  assert.deepEqual(
    publicationFeatures(entitlement(['m5.configure']), rules, draft(false, { mode: 'required' })),
    generic,
  );
  // The subscription itself is not usable.
  for (const extra of [
    { freshness: 'stale' as const },
    { active: false },
    { recognizedPolicyId: null },
    { qualifyingUsageDisposition: 'DENY' as const },
  ])
    assert.deepEqual(publicationFeatures(entitlement(standard, extra), rules, draft(true)), generic);
});
