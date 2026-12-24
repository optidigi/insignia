import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { ConfigTimingDiagnostic } from '@insignia/observability';
import { timeConfigRequest } from '../../src/server/admin/config-timing.ts';
import {
  type IncludedReads,
  includedHoldersRead,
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
    includedProducts: features.includes('m5.one-product') ? 1 : null,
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

const publish = (places: number | null, productId: string, reads: Partial<IncludedReads>) =>
  publicationEligibility({
    entitlement: entitlement(standard, { includedProducts: places }),
    rules,
    draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
    productId: `gid://shopify/Product/${productId}`,
    included: () => assert.fail('no included products read'),
    holders: () => assert.fail('no Shopify read'),
    ...reads,
  });
const reason =
  'Free includes one live customizable product, and another product holds it. Choose this product for Free or upgrade.';
const refused = { allowed: false, code: 'FREE_PRODUCT_TAKEN', reason };

test('#1332: a plan with a number publishes that many products; one without a number reads nothing', async () => {
  assert.deepEqual(await publish(null, '222', {}), { allowed: true, reason: null });
  for (const places of [1, 3, 25]) {
    const asked: number[] = [];
    const held = Array.from({ length: places }, (_, index) => String(100 + index));
    const included = (productIds: string[]) => async (count: number) => {
      asked.push(count);
      return { productIds };
    };
    const allowed = { allowed: true, reason: null, places };
    // A free place, and a product that has one: no Shopify read.
    assert.deepEqual(await publish(places, '222', { included: included(held.slice(1)) }), allowed);
    assert.deepEqual(await publish(places, '100', { included: included(held) }), allowed);
    // Full: refused, and named when Shopify gave a title.
    assert.deepEqual(
      await publish(places, '222', {
        included: included(held),
        holders: async (ids) => {
          assert.deepEqual(ids, held);
          return { gone: [], title: 'Team hoodie' };
        },
      }),
      { ...refused, freeProductTitle: 'Team hoodie' },
    );
    assert.deepEqual(asked, [places, places, places]);
  }
});

test('a plan that is not usable is refused before its number is read', async () => {
  const result = await publicationEligibility({
    entitlement: entitlement([], { includedProducts: null, recognizedPolicyId: null, active: false }),
    rules,
    draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
    productId: 'gid://shopify/Product/222',
    included: () => assert.fail('no included products read'),
    holders: () => assert.fail('no Shopify read'),
  });
  assert.equal(result.code, 'PLAN_FEATURE_REQUIRED');
});

test('#945: a product deleted in Shopify holds no place; a failed read is no proof', async () => {
  const included = async () => ({ productIds: ['111'] });
  assert.deepEqual(await publish(1, '222', { included, holders: async () => ({ gone: ['111'], title: null }) }), {
    allowed: true,
    reason: null,
    places: 1,
    goneProducts: ['111'],
  });
  const holders = async () => {
    throw new Error('Shopify throttled');
  };
  assert.deepEqual(await publish(1, '222', { included, holders }), refused);
});

test('#945: one product is read with its title, more in one read per 100; only Shopify’s answer makes one gone', async () => {
  const identities: string[] = [];
  const reads: number[] = [];
  const holders = (
    product: { id: string; title?: string } | null,
    presence: (ids: readonly string[]) => Promise<{ deleted: string[] }> = () => assert.fail('no presence read'),
  ) =>
    includedHoldersRead(
      async (id) => {
        identities.push(id);
        return { product, shopCurrency: 'EUR' };
      },
      (ids) => {
        reads.push(ids.length);
        return presence(ids);
      },
    );
  assert.deepEqual(await holders(null)(['111']), { gone: ['111'], title: null });
  assert.deepEqual(await holders({ id: 'gid://shopify/Product/111', title: ' Cap ' })(['111']), {
    gone: [],
    title: 'Cap',
  });
  assert.deepEqual(await holders({ id: 'gid://shopify/Product/111' })(['111']), { gone: [], title: null });
  assert.deepEqual(identities, Array(3).fill('gid://shopify/Product/111'));
  const many = Array.from({ length: 250 }, (_, index) => String(1000 + index));
  assert.deepEqual(await holders(null, async () => ({ deleted: [] }))(many), { gone: [], title: null });
  assert.deepEqual(reads, [100, 100, 50]);
  assert.deepEqual(await holders(null, async () => ({ deleted: ['1003'] }))(many), { gone: ['1003'], title: null });
  assert.equal(identities.length, 3);
  await assert.rejects(
    holders(null, async () => {
      throw new Error('ACCESS_DENIED');
    })(many),
    /ACCESS_DENIED/,
  );
  // Inside an editor read, the Shopify call is its own span.
  const reported: ConfigTimingDiagnostic[] = [];
  await timeConfigRequest(
    '01234567-89ab-4cde-8123-456789abcdef',
    () => holders(null)(['111']),
    () => ({ operation: 'read', outcome: 'success' }),
    (timing) => reported.push(timing),
  );
  assert.deepEqual(
    reported.flatMap((timing) => timing.spans.map((span) => span.stage)),
    ['free-product-read'],
  );
});
