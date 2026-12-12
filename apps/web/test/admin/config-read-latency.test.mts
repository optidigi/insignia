import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MerchantDraft } from '@insignia/contracts';
import { createMerchantConfigService } from '../../src/server/merchant-config.ts';
import { fixtureCore } from './support/durable-core.mts';
import { adminActor, configRecord, unexpected } from './support/fixtures.mts';

// #713: the editor read starts its currency, Partner subscription and database reads together, then decides
// publish eligibility in the same order as before, so the reason a merchant sees does not change.
const productId = 'gid://shopify/Product/111';
const actor = adminActor();
const product = { id: productId, title: 'Synthetic garment', status: 'ACTIVE' as const, imageUrl: null, variants: [] };
function draft(overrides: Partial<MerchantDraft> = {}) {
  return {
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency: 'USD',
    methods: [{ id: 'print' }],
    placements: [{ id: 'front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: false }],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'product_111', width: 800, height: 900 },
          variantImages: [],
          placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 80, height: 60 } }],
    },
    ...overrides,
  };
}
type Reads = {
  currency?: () => Promise<string>;
  partner?: () => Promise<(draft: MerchantDraft) => Promise<{ allowed: boolean; reason: string | null }>>;
  draft?: unknown;
};
function seen<T>(calls: string[], name: string, value: T): T {
  calls.push(name);
  return value;
}
function service(reads: Reads = {}) {
  const calls: string[] = [];
  const core = fixtureCore({
    tenants: {
      getActiveAuthorizationScope: async () => ({
        shopId: actor.tenantShopId,
        shopDomain: actor.shop,
        shopifyShopId: '1',
        installationGeneration: '1',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 0,
      }),
    },
    configs: {
      getByProduct: async () =>
        configRecord({ shopId: actor.tenantShopId, externalProductId: '111', draftValue: reads.draft ?? draft() }),
      getCurrentPublication: async () => seen(calls, 'db:publication', null),
      getAvailabilityRecovery: async () => seen(calls, 'db:recovery', null),
      getPublicationAbandonment: async () => seen(calls, 'db:abandonment', null),
    },
  });
  return {
    calls,
    configs: createMerchantConfigService({
      core,
      catalog: {
        get: async () => seen(calls, 'catalog:get', product),
        shopCurrency: async () => seen(calls, 'currency', (reads.currency ?? (async () => 'USD'))()),
        identity: unexpected,
      },
      eligibility: () => assert.fail('the editor read uses the split eligibility read'),
      readEligibility: async () => {
        calls.push('partner');
        return (reads.partner ?? (async () => async () => ({ allowed: true, reason: null })))();
      },
      publication: unexpected,
    }),
  };
}
async function eligibility(reads: Reads) {
  const f = service(reads);
  const view = await f.configs.read(actor, productId, product);
  return { view, eligibility: view.config?.publishEligibility, calls: f.calls };
}
const providerDown = async (): Promise<never> => {
  throw new Error('provider unavailable');
};

test('#713: an eligible draft is allowed and the route-read product is not read again', async () => {
  const { view, eligibility: result, calls } = await eligibility({});
  assert.deepEqual(result, { allowed: true, reason: null });
  assert.equal(view.product, product);
  assert.equal(view.config?.currentShopCurrency, 'USD');
  assert.ok(!calls.includes('catalog:get'));
  assert.equal(calls.filter((call) => call === 'currency').length, 1);
  assert.equal(calls.filter((call) => call === 'partner').length, 1);
});

test('#713: a changed shop currency is the reason, even when the Partner read also fails', async () => {
  const reason = 'Shop currency changed. Review amounts and adopt the current shop currency.';
  for (const partner of [undefined, providerDown]) {
    const { view, eligibility: result } = await eligibility({ currency: async () => 'EUR', partner });
    assert.deepEqual(result, { allowed: false, reason });
    assert.equal(view.config?.currentShopCurrency, 'EUR');
  }
});

test('#713: a denied entitlement keeps its own reason', async () => {
  const denied = { allowed: false, reason: 'Upgrade to publish this product.' };
  const { eligibility: result } = await eligibility({ partner: async () => async () => denied });
  assert.deepEqual(result, denied);
});

test('#713: a failed Partner read is the generic unavailable reason', async () => {
  const { view, eligibility: result } = await eligibility({ partner: providerDown });
  assert.deepEqual(result, { allowed: false, reason: 'Draft or entitlement unavailable' });
  assert.equal(view.config?.currentShopCurrency, 'USD');
});

test('#713: when the currency and Partner reads both fail, the currency failure decides, as before', async () => {
  const { view, eligibility: result } = await eligibility({ currency: providerDown, partner: providerDown });
  assert.deepEqual(result, { allowed: false, reason: 'Draft or entitlement unavailable' });
  assert.equal(view.config?.currentShopCurrency, null);
});

test('#713: an optional, incomplete or historical draft keeps its reason and makes no Partner read', async () => {
  const required = 'Configured products require customization. Review and save the required policy.';
  const unavailable = 'Draft or entitlement unavailable';
  const historical = 'This historical configuration needs a new Lean price proposal before publication.';
  const cases: [string, unknown, string][] = [
    ['optional', draft({ mode: 'optional' }), required],
    ['incomplete', draft({ methods: [] }), unavailable],
    ['unparseable', { version: 'm5-merchant-draft-v1' }, unavailable],
    ['historical', draft({ shopCurrency: 'JPY' }), historical],
  ];
  for (const [name, value, reason] of cases) {
    const { eligibility: result, calls } = await eligibility({ draft: value });
    assert.deepEqual(result, { allowed: false, reason }, name);
    assert.equal(calls.filter((call) => call === 'partner').length, 0, name);
    assert.equal(calls.filter((call) => call === 'currency').length, 1, name);
  }
});

test('#713: a valid required draft makes one Partner read, also when the shop currency then differs', async () => {
  // Valid and required is the condition for the Partner read; a changed currency is learned only from the
  // currency read it overlaps, so that case still makes the read and discards it.
  for (const currency of [undefined, async () => 'EUR']) {
    const { calls } = await eligibility({ currency });
    assert.equal(calls.filter((call) => call === 'partner').length, 1);
  }
});

test('#713: the currency, Partner and database reads all start before any of them finishes', async () => {
  const started: string[] = [];
  let openedBy: 'all-started' | 'timeout' | null = null;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waitFor = async <T,>(name: string, value: T) => {
    started.push(name);
    if (started.length === 5) {
      openedBy ??= 'all-started';
      release();
    }
    await gate;
    return value;
  };
  const core = fixtureCore({
    tenants: {
      getActiveAuthorizationScope: async () => ({
        shopId: actor.tenantShopId,
        shopDomain: actor.shop,
        shopifyShopId: '1',
        installationGeneration: '1',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 0,
      }),
    },
    configs: {
      getByProduct: async () =>
        configRecord({ shopId: actor.tenantShopId, externalProductId: '111', draftValue: draft() }),
      getCurrentPublication: () => waitFor('publication', null),
      getAvailabilityRecovery: () => waitFor('recovery', null),
      getPublicationAbandonment: () => waitFor('abandonment', null),
    },
  });
  const configs = createMerchantConfigService({
    core,
    catalog: { get: unexpected, shopCurrency: () => waitFor('currency', 'USD'), identity: unexpected },
    eligibility: unexpected,
    readEligibility: () => waitFor('partner', async () => ({ allowed: true, reason: null })),
    publication: unexpected,
  });
  const timeout = setTimeout(() => {
    openedBy ??= 'timeout';
    release();
  }, 1_000);
  const view = await configs.read(actor, productId, product);
  clearTimeout(timeout);
  // A sequential read would wait at its first read until the timeout; here every read had started first.
  assert.equal(openedBy, 'all-started');
  assert.deepEqual([...started].sort(), ['abandonment', 'currency', 'partner', 'publication', 'recovery']);
  assert.deepEqual(view.config?.publishEligibility, { allowed: true, reason: null });
});

test('#713: a product without a configuration makes no currency or Partner read', async () => {
  const calls: string[] = [];
  const core = fixtureCore({
    tenants: {
      getActiveAuthorizationScope: async () => ({
        shopId: actor.tenantShopId,
        shopDomain: actor.shop,
        shopifyShopId: '1',
        installationGeneration: '1',
        authorizationGeneration: '11111111-1111-4111-8111-111111111111',
        authorizationEpoch: 0,
      }),
    },
    configs: { getByProduct: async () => null },
  });
  const configs = createMerchantConfigService({
    core,
    catalog: { get: unexpected, shopCurrency: async () => seen(calls, 'currency', 'USD'), identity: unexpected },
    eligibility: unexpected,
    readEligibility: async () => seen(calls, 'partner', async () => ({ allowed: true, reason: null })),
    publication: unexpected,
  });
  assert.deepEqual(await configs.read(actor, productId, product), { product, config: null });
  assert.deepEqual(calls, []);
});
