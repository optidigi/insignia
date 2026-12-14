import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { ConfigTimingDiagnostic } from '@insignia/observability';
import { timeConfigRequest } from '../../src/server/admin/config-timing.ts';
import {
  freeProductExistence,
  publicationEligibility,
  publicationFeatures,
} from '../../src/server/admin/publication-features.ts';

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

test('Free publishes one product: the first, or the chosen one, and refuses a second', async () => {
  const free = entitlement([...standard, 'm5.one-product'], { recognizedPolicyId: 'free' });
  const refused = {
    allowed: false,
    reason: 'Free supports one live customizable product. Choose this product for Free or upgrade.',
  };
  const decide = (productId: string, state: { chosen: string | null; published: boolean }) =>
    publicationEligibility({
      entitlement: free,
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId,
      freeProduct: async () => state.chosen,
      hasPublished: async () => state.published,
      freeProductExists: async () => true,
    });
  const first = 'gid://shopify/Product/111';
  const second = 'gid://shopify/Product/222';
  // Before any product is live, the first publish is allowed and marked so publication records the choice.
  assert.deepEqual(await decide(first, { chosen: null, published: false }), {
    allowed: true,
    reason: null,
    singleProduct: true,
  });
  // Once the first product is the Free product, it stays publishable and a second product is refused.
  assert.deepEqual(await decide(first, { chosen: '111', published: true }), {
    allowed: true,
    reason: null,
    singleProduct: true,
  });
  assert.deepEqual(await decide(second, { chosen: '111', published: true }), refused);
  // A product already live without a recorded choice also refuses another one.
  assert.deepEqual(await decide(second, { chosen: null, published: true }), refused);
  // Paid plans have no one-product limit.
  assert.deepEqual(
    await publicationEligibility({
      entitlement: entitlement(standard),
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId: second,
      freeProduct: () => assert.fail('a paid plan reads no Free product'),
      hasPublished: () => assert.fail('a paid plan reads no publication'),
      freeProductExists: () => assert.fail('a paid plan reads no catalog'),
    }),
    { allowed: true, reason: null },
  );
});

test('#945: a Free product deleted in Shopify no longer holds the slot', async () => {
  const free = entitlement([...standard, 'm5.one-product'], { recognizedPolicyId: 'free' });
  const refused = {
    allowed: false,
    reason: 'Free supports one live customizable product. Choose this product for Free or upgrade.',
  };
  const checked: string[] = [];
  const decide = (
    productId: string,
    state: { chosen: string | null; published: boolean; exists: () => Promise<boolean> },
  ) =>
    publicationEligibility({
      entitlement: free,
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId,
      freeProduct: async () => state.chosen,
      hasPublished: async () => state.published,
      freeProductExists: async (product) => {
        checked.push(product);
        return state.exists();
      },
    });
  const replacement = 'gid://shopify/Product/222';
  // The chosen product was deleted: the publish may proceed and names the stale choice for publication to replace.
  assert.deepEqual(await decide(replacement, { chosen: '111', published: true, exists: async () => false }), {
    allowed: true,
    reason: null,
    singleProduct: true,
    staleFreeProduct: '111',
  });
  assert.deepEqual(checked, ['111']);
  // A chosen product that still exists, in any status, keeps the slot.
  assert.deepEqual(await decide(replacement, { chosen: '111', published: true, exists: async () => true }), refused);
  // A failed read is no proof of deletion: the slot stays held.
  assert.deepEqual(
    await decide(replacement, {
      chosen: '111',
      published: true,
      exists: async () => {
        throw new Error('Shopify throttled');
      },
    }),
    refused,
  );
  checked.length = 0;
  // Publishing the chosen product, or deciding without a choice, reads no catalog.
  assert.deepEqual(
    await decide('gid://shopify/Product/111', { chosen: '111', published: true, exists: async () => false }),
    { allowed: true, reason: null, singleProduct: true },
  );
  assert.deepEqual(await decide(replacement, { chosen: null, published: true, exists: async () => false }), refused);
  assert.deepEqual(checked, []);
});

test('#945: the Free product check reads the product identity, timed, and only a null product is missing', async () => {
  const asked: string[] = [];
  const exists = (answer: () => Promise<{ product: { id: string } | null; shopCurrency: string }>) =>
    freeProductExistence(async (productId) => {
      asked.push(productId);
      return answer();
    });
  assert.equal(await exists(async () => ({ product: null, shopCurrency: 'EUR' }))('111'), false);
  assert.equal(
    await exists(async () => ({ product: { id: 'gid://shopify/Product/111' }, shopCurrency: 'EUR' }))('111'),
    true,
  );
  assert.deepEqual(asked, ['gid://shopify/Product/111', 'gid://shopify/Product/111']);
  // A failed read rejects; the decision treats that as the product still existing.
  await assert.rejects(
    exists(async () => {
      throw new Error('ACCESS_DENIED');
    })('111'),
    /ACCESS_DENIED/,
  );
  // Inside an editor read, the Shopify call is its own span.
  const reported: ConfigTimingDiagnostic[] = [];
  await timeConfigRequest(
    '01234567-89ab-4cde-8123-456789abcdef',
    () => exists(async () => ({ product: null, shopCurrency: 'EUR' }))('111'),
    () => ({ operation: 'read', outcome: 'success' }),
    (timing) => reported.push(timing),
  );
  assert.deepEqual(
    reported.flatMap((timing) => timing.spans.map((span) => span.stage)),
    ['free-product-read'],
  );
});
