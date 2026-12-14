import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntitlementProjection } from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import type { ConfigTimingDiagnostic } from '@insignia/observability';
import { timeConfigRequest } from '../../src/server/admin/config-timing.ts';
import {
  eligibilityDecisions,
  freeProductHolderRead,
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
  const reason =
    'Free includes one live customizable product, and another product holds it. Choose this product for Free or upgrade.';
  const refused = { allowed: false, code: 'FREE_PRODUCT_TAKEN', reason, freeProductTitle: 'Team hoodie' };
  const decide = (productId: string, state: { chosen: string | null; published: boolean }) =>
    publicationEligibility({
      entitlement: free,
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId,
      freeProduct: async () => state.chosen,
      hasPublished: async () => state.published,
      freeProductHolder: async () => ({ title: 'Team hoodie' }),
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
  // The refusal has its own code and names the product holding Free.
  assert.deepEqual(await decide(second, { chosen: '111', published: true }), refused);
  // A product already live without a recorded choice also refuses another one; no product is named.
  assert.deepEqual(await decide(second, { chosen: null, published: true }), {
    allowed: false,
    code: 'FREE_PRODUCT_TAKEN',
    reason,
  });
  // Paid plans have no one-product limit.
  assert.deepEqual(
    await publicationEligibility({
      entitlement: entitlement(standard),
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId: second,
      freeProduct: () => assert.fail('a paid plan reads no Free product'),
      hasPublished: () => assert.fail('a paid plan reads no publication'),
      freeProductHolder: () => assert.fail('a paid plan reads no catalog'),
    }),
    { allowed: true, reason: null },
  );
});

test('#945: a Free product deleted in Shopify no longer holds the slot', async () => {
  const free = entitlement([...standard, 'm5.one-product'], { recognizedPolicyId: 'free' });
  const reason =
    'Free includes one live customizable product, and another product holds it. Choose this product for Free or upgrade.';
  const refused = { allowed: false, code: 'FREE_PRODUCT_TAKEN', reason };
  const checked: string[] = [];
  const decide = (
    productId: string,
    state: { chosen: string | null; published: boolean; exists: () => Promise<{ title: string | null } | null> },
  ) =>
    publicationEligibility({
      entitlement: free,
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId,
      freeProduct: async () => state.chosen,
      hasPublished: async () => state.published,
      freeProductHolder: async (product) => {
        checked.push(product);
        return state.exists();
      },
    });
  const replacement = 'gid://shopify/Product/222';
  // The chosen product was deleted: the publish may proceed and names the stale choice for publication to replace.
  assert.deepEqual(await decide(replacement, { chosen: '111', published: true, exists: async () => null }), {
    allowed: true,
    reason: null,
    singleProduct: true,
    staleFreeProduct: '111',
  });
  assert.deepEqual(checked, ['111']);
  // A chosen product that still exists, in any status, keeps the slot.
  assert.deepEqual(
    await decide(replacement, { chosen: '111', published: true, exists: async () => ({ title: 'Cap' }) }),
    { ...refused, freeProductTitle: 'Cap' },
  );
  // A failed read is no proof of deletion: the slot stays held, and no product is named.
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
    await decide('gid://shopify/Product/111', { chosen: '111', published: true, exists: async () => null }),
    { allowed: true, reason: null, singleProduct: true },
  );
  assert.deepEqual(await decide(replacement, { chosen: null, published: true, exists: async () => null }), refused);
  assert.deepEqual(checked, []);
});

test('#945: the Free product check reads the product identity, timed, and only a null product is missing', async () => {
  const asked: string[] = [];
  const exists = (answer: () => Promise<{ product: { id: string; title?: string } | null; shopCurrency: string }>) =>
    freeProductHolderRead(async (productId) => {
      asked.push(productId);
      return answer();
    });
  assert.equal(await exists(async () => ({ product: null, shopCurrency: 'EUR' }))('111'), null);
  assert.deepEqual(
    await exists(async () => ({ product: { id: 'gid://shopify/Product/111', title: 'Cap' }, shopCurrency: 'EUR' }))(
      '111',
    ),
    { title: 'Cap' },
  );
  // A product read without its title is still held, unnamed.
  assert.deepEqual(
    await exists(async () => ({ product: { id: 'gid://shopify/Product/111' }, shopCurrency: 'EUR' }))('111'),
    { title: null },
  );
  assert.deepEqual(asked, ['gid://shopify/Product/111', 'gid://shopify/Product/111', 'gid://shopify/Product/111']);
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

test('the editor starts the Free database reads with the subscription read; Shopify is read only on Free', async () => {
  const free = entitlement([...standard, 'm5.one-product'], { recognizedPolicyId: 'free' });
  const productId = 'gid://shopify/Product/222';
  const started: string[] = [];
  const reads = (chosen: string | null, holder: () => Promise<{ title: string | null } | null>) => ({
    freeProduct: async () => {
      started.push('free-product');
      return chosen;
    },
    hasPublished: async () => {
      started.push('published');
      return true;
    },
    freeProductHolder: (number: string) => {
      started.push(`catalog:${number}`);
      return holder();
    },
  });
  const decision = (input: { entitlement: EntitlementProjection; productId?: string }) => ({
    entitlement: input.entitlement,
    rules,
    draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
    productId: input.productId ?? productId,
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  // Created before the plan is known: only the database read starts.
  const decide = eligibilityDecisions(
    reads('111', async () => ({ title: 'Team hoodie' })),
    { productId },
  );
  await tick();
  assert.deepEqual(started, ['free-product']);
  // A paid plan reaches no Free read, and makes no catalog read.
  assert.deepEqual(await decide(decision({ entitlement: entitlement(standard) })), { allowed: true, reason: null });
  await tick();
  assert.deepEqual(started, ['free-product']);

  // On Free the decision uses the early database read and only then reads the holding product from Shopify.
  started.length = 0;
  const onFree = eligibilityDecisions(
    reads('111', async () => ({ title: 'Team hoodie' })),
    { productId },
  );
  assert.deepEqual(await onFree(decision({ entitlement: free })), {
    allowed: false,
    code: 'FREE_PRODUCT_TAKEN',
    reason:
      'Free includes one live customizable product, and another product holds it. Choose this product for Free or upgrade.',
    freeProductTitle: 'Team hoodie',
  });
  assert.deepEqual(started, ['free-product', 'catalog:111']);
  // A later decision (a publish command's) reads current state again.
  started.length = 0;
  await onFree(decision({ entitlement: free }));
  assert.deepEqual(started, ['free-product', 'catalog:111']);
  // A decision about another product than the one read ahead reads for itself.
  started.length = 0;
  const other = eligibilityDecisions(
    reads('111', async () => null),
    { productId: 'gid://shopify/Product/333' },
  );
  await tick();
  assert.equal((await other(decision({ entitlement: free }))).allowed, true);
  assert.deepEqual(started, ['free-product', 'free-product', 'catalog:111']);

  // Without a choice, the publication read starts early too.
  started.length = 0;
  eligibilityDecisions(
    reads(null, async () => null),
    { productId },
  );
  await tick();
  assert.deepEqual(started, ['free-product', 'published']);

  // A failed early read is never unhandled; the decision that reaches it fails as before.
  const failing = eligibilityDecisions(
    {
      freeProduct: async () => {
        throw new Error('database unavailable');
      },
      hasPublished: async () => true,
      freeProductHolder: async () => null,
    },
    { productId },
  );
  await tick();
  await assert.rejects(failing(decision({ entitlement: free })), /database unavailable/);
  // A failed catalog read keeps the slot.
  const throttled = eligibilityDecisions(
    reads('111', async () => {
      throw new Error('Shopify throttled');
    }),
    { productId },
  );
  assert.equal((await throttled(decision({ entitlement: free }))).code, 'FREE_PRODUCT_TAKEN');
});

test('#945: a chosen product already marked as deleted in Shopify is answered without the identity read', async () => {
  const asked: string[] = [];
  const checked: string[] = [];
  const holder = (marked: boolean) =>
    freeProductHolderRead(
      async (productId) => {
        asked.push(productId);
        return { product: { id: productId, title: 'Cap' }, shopCurrency: 'EUR' };
      },
      async (productNumber) => {
        checked.push(productNumber);
        return marked;
      },
    );
  assert.equal(await holder(true)('111'), null);
  assert.deepEqual([checked, asked], [['111'], []]);
  // An unmarked product still asks Shopify, and only Shopify's answer decides.
  assert.deepEqual(await holder(false)('111'), { title: 'Cap' });
  assert.deepEqual(asked, ['gid://shopify/Product/111']);
  // A failed database read is no proof of deletion either: the decision keeps the slot.
  const failing = freeProductHolderRead(
    async () => assert.fail('no identity read after a failed mark read'),
    async () => {
      throw new Error('database unavailable');
    },
  );
  await assert.rejects(failing('111'), /database unavailable/);
  const free = entitlement([...standard, 'm5.one-product'], { recognizedPolicyId: 'free' });
  const decide = eligibilityDecisions({
    freeProduct: async () => '111',
    hasPublished: async () => true,
    freeProductHolder: failing,
  });
  assert.equal(
    (
      await decide({
        entitlement: free,
        rules,
        draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
        productId: 'gid://shopify/Product/222',
      })
    ).code,
    'FREE_PRODUCT_TAKEN',
  );
  // On a paid plan the mark is never read: the holder read stays lazy.
  checked.length = 0;
  const paid = eligibilityDecisions(
    { freeProduct: async () => '111', hasPublished: async () => true, freeProductHolder: holder(true) },
    { productId: 'gid://shopify/Product/222' },
  );
  await paid({
    entitlement: entitlement(standard),
    rules,
    draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
    productId: 'gid://shopify/Product/222',
  });
  assert.deepEqual(checked, []);
});

test('#945: with no Free choice, only products still in Shopify count as published', async () => {
  const free = entitlement([...standard, 'm5.one-product'], { recognizedPolicyId: 'free' });
  // hasPublished is the database-only fact, which skips setups marked as deleted in Shopify.
  assert.deepEqual(
    await publicationEligibility({
      entitlement: free,
      rules,
      draft: draft(false, { mode: 'required' }) as unknown as MerchantDraft,
      productId: 'gid://shopify/Product/222',
      freeProduct: async () => null,
      hasPublished: async () => false,
      freeProductHolder: () => assert.fail('no choice reads no catalog'),
    }),
    { allowed: true, reason: null, singleProduct: true },
  );
});
