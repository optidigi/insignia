import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MerchantDraft } from '@insignia/contracts';
import {
  ConfigProductNotFoundError,
  createMerchantConfigService,
  type Eligibility,
} from '../../src/server/merchant-config.ts';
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
  partner?: () => Promise<(draft: MerchantDraft) => Promise<Eligibility>>;
  draft?: unknown;
  storePreparingUntil?: string | null;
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
      ...(reads.storePreparingUntil !== undefined
        ? { storePreparingUntil: () => seen(calls, 'preparing', reads.storePreparingUntil ?? null) }
        : {}),
    }),
  };
}
/** Reads the editor view as the route does: its product read is still in flight (#713). */
async function eligibility(reads: Reads) {
  const f = service(reads);
  const view = await f.configs.read(actor, productId, Promise.resolve(product));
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
    assert.deepEqual(result, { allowed: false, refusalCode: 'SHOP_CURRENCY_CHANGED', reason });
    assert.equal(view.config?.currentShopCurrency, 'EUR');
  }
});

test('#713: a denied entitlement keeps its own reason', async () => {
  const denied = { allowed: false, reason: 'Upgrade to publish this product.' };
  const { eligibility: result } = await eligibility({ partner: async () => async () => denied });
  // The admin says it by code, never by this English reason; a plan refusal without a code is the generic plan refusal.
  assert.deepEqual(result, { ...denied, refusalCode: 'PLAN_FEATURE_REQUIRED' });
});

test('a refusal keeps its own code in the view, and Free adds the holding product', async () => {
  const logo = {
    allowed: false,
    code: 'LOGO_LATER_PLAN_REQUIRED',
    reason: 'Orders without artwork need Insignia Pro.',
  };
  assert.deepEqual((await eligibility({ partner: async () => async () => logo as never })).eligibility, {
    allowed: false,
    refusalCode: logo.code,
    reason: logo.reason,
  });
  const taken = {
    allowed: false,
    code: 'FREE_PRODUCT_TAKEN',
    reason: 'Free holds one.',
    freeProductTitle: 'Team hoodie',
  };
  assert.deepEqual((await eligibility({ partner: async () => async () => taken as never })).eligibility, {
    ...taken,
    refusalCode: taken.code,
  });
  const unnamed = { allowed: false, code: 'FREE_PRODUCT_TAKEN', reason: 'Free holds one.' };
  assert.deepEqual((await eligibility({ partner: async () => async () => unnamed as never })).eligibility, {
    ...unnamed,
    refusalCode: unnamed.code,
  });
});

test('#713: a failed Partner read is the generic unavailable reason', async () => {
  const { view, eligibility: result } = await eligibility({ partner: providerDown });
  assert.deepEqual(result, {
    allowed: false,
    refusalCode: 'PUBLICATION_UNAVAILABLE',
    reason: 'Draft or entitlement unavailable',
  });
  assert.equal(view.config?.currentShopCurrency, 'USD');
});

test('#713: when the currency and Partner reads both fail, the currency failure decides, as before', async () => {
  const { view, eligibility: result } = await eligibility({ currency: providerDown, partner: providerDown });
  assert.deepEqual(result, {
    allowed: false,
    refusalCode: 'PUBLICATION_UNAVAILABLE',
    reason: 'Draft or entitlement unavailable',
  });
  assert.equal(view.config?.currentShopCurrency, null);
});

test('#713: an optional, incomplete or historical draft keeps its reason and makes no Partner read', async () => {
  const required = 'Configured products require customization. Review and save the required policy.';
  const unavailable = 'Draft or entitlement unavailable';
  const historical = 'This historical configuration needs a new Lean price proposal before publication.';
  // Lean prices have no setup charge; only an older configuration can hold one.
  const setupCharge = {
    id: 'setup',
    scope: { kind: 'general' as const },
    role: 'setup' as const,
    rate: { kind: 'fixed' as const, amount: { shopDecimal: '20.00', presentmentOverrides: [] } },
  };
  const cases: [string, unknown, string, string][] = [
    ['optional', draft({ mode: 'optional' }), 'REQUIRED_MODE_REQUIRED', required],
    ['incomplete', draft({ methods: [] }), 'PUBLICATION_UNAVAILABLE', unavailable],
    ['unparseable', { version: 'm5-merchant-draft-v1' }, 'PUBLICATION_UNAVAILABLE', unavailable],
    ['historical', draft({ pricingRules: [setupCharge] }), 'LEAN_PRICING_INVALID', historical],
  ];
  for (const [name, value, code, reason] of cases) {
    const { eligibility: result, calls } = await eligibility({ draft: value });
    assert.deepEqual(result, { allowed: false, refusalCode: code, reason }, name);
    assert.equal(calls.filter((call) => call === 'partner').length, 0, name);
    assert.equal(calls.filter((call) => call === 'currency').length, 1, name);
  }
});

test('a gift card can’t be published, whatever its draft and plan allow', async () => {
  const view = await service({}).configs.read(
    actor,
    productId,
    Promise.resolve({ ...product, isGiftCard: true as const }),
  );
  assert.deepEqual(view.config?.publishEligibility, {
    allowed: false,
    refusalCode: 'GIFT_CARD_UNSUPPORTED',
    reason: 'Shopify does not support customizing gift cards.',
  });
});

test('#713: a valid required draft makes one Partner read, also when the shop currency then differs', async () => {
  // Valid and required is the condition for the Partner read; a changed currency is learned only from the
  // currency read it overlaps, so that case still makes the read and discards it.
  for (const currency of [undefined, async () => 'EUR']) {
    const { calls } = await eligibility({ currency });
    assert.equal(calls.filter((call) => call === 'partner').length, 1);
  }
});

test('#713: the product, currency, Partner and database reads all start before any of them finishes', async () => {
  const started: string[] = [];
  let openedBy: 'all-started' | 'timeout' | null = null;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waitFor = async <T,>(name: string, value: T) => {
    started.push(name);
    if (started.length === 6) {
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
  // The route's product read, started before the view's reads and answered only once they have all started.
  const view = await configs.read(actor, productId, waitFor('product', product));
  clearTimeout(timeout);
  // A sequential read would wait at its first read until the timeout; here every read had started first.
  assert.equal(openedBy, 'all-started');
  assert.deepEqual([...started].sort(), ['abandonment', 'currency', 'partner', 'product', 'publication', 'recovery']);
  assert.equal(view.product, product);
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

/** A route-style product read answered on demand, with the service's other reads recorded as they start. */
function deferredProduct() {
  let answer: (value: typeof product | null | Error) => void = () => {};
  const read = new Promise<typeof product | null>((resolve, reject) => {
    answer = (value) => (value instanceof Error ? reject(value) : resolve(value));
  });
  return { read, answer };
}
async function settledTurns() {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

test('#713: a missing product is not found, and the currency and Partner reads it overlapped are discarded', async (t) => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));
  for (const [name, answered] of [
    ['missing', null],
    ['another product', { ...product, id: 'gid://shopify/Product/999' }],
  ] as const)
    for (const failing of [false, true]) {
      const f = service({
        currency: failing ? providerDown : undefined,
        partner: failing ? providerDown : undefined,
      });
      const deferred = deferredProduct();
      const view = f.configs.read(actor, productId, deferred.read);
      await settledTurns();
      // The currency and Partner reads started while the product read was in flight.
      assert.deepEqual(
        f.calls.filter((call) => call === 'currency' || call === 'partner'),
        ['currency', 'partner'],
        name,
      );
      deferred.answer(answered);
      await assert.rejects(view, ConfigProductNotFoundError, name);
    }
  await settledTurns();
  assert.deepEqual(unhandled, []);
});

test('#713: a failed database read it overlapped is discarded for a missing product, and answers for a present one', async (t) => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));
  const failing = () => {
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
        getCurrentPublication: async () => {
          throw new Error('publication read unavailable');
        },
        getAvailabilityRecovery: async () => null,
        getPublicationAbandonment: async () => null,
      },
    });
    return createMerchantConfigService({
      core,
      catalog: { get: unexpected, shopCurrency: async () => 'USD', identity: unexpected },
      eligibility: unexpected,
      readEligibility: async () => async () => ({ allowed: true, reason: null }),
      publication: unexpected,
    });
  };
  const deferred = deferredProduct();
  const missing = failing().read(actor, productId, deferred.read);
  await settledTurns();
  deferred.answer(null);
  await assert.rejects(missing, ConfigProductNotFoundError);
  await assert.rejects(failing().read(actor, productId, Promise.resolve(product)), /publication read unavailable/);
  await settledTurns();
  assert.deepEqual(unhandled, []);
});

test('#713: a failed product read is the answer, even when the reads it overlapped also fail', async (t) => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  t.after(() => process.off('unhandledRejection', record));
  const f = service({ currency: providerDown, partner: providerDown });
  const deferred = deferredProduct();
  const view = f.configs.read(actor, productId, deferred.read);
  await settledTurns();
  const failure = new Error('catalog unavailable');
  deferred.answer(failure);
  await assert.rejects(view, (error) => error === failure);
  await settledTurns();
  assert.deepEqual(unhandled, []);
});

test('#713: a missing product answers before a failed tenant or configuration read', async () => {
  for (const failing of ['tenant', 'config'] as const) {
    const core = fixtureCore({
      tenants: {
        getActiveAuthorizationScope: async () => {
          if (failing === 'tenant') throw new Error('database unavailable');
          return {
            shopId: actor.tenantShopId,
            shopDomain: actor.shop,
            shopifyShopId: '1',
            installationGeneration: '1',
            authorizationGeneration: '11111111-1111-4111-8111-111111111111',
            authorizationEpoch: 0,
          };
        },
      },
      configs: {
        getByProduct: async () => {
          throw new Error('database unavailable');
        },
      },
    });
    const configs = createMerchantConfigService({
      core,
      catalog: { get: unexpected, shopCurrency: unexpected, identity: unexpected },
      eligibility: unexpected,
      readEligibility: unexpected,
      publication: unexpected,
    });
    await assert.rejects(configs.read(actor, productId, Promise.resolve(null)), ConfigProductNotFoundError, failing);
    await assert.rejects(configs.read(actor, productId, Promise.resolve(product)), /database unavailable/, failing);
  }
});

test('#713: a product without a configuration waits for its product read, and a missing one is not found', async () => {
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
    catalog: { get: unexpected, shopCurrency: unexpected, identity: unexpected },
    eligibility: unexpected,
    readEligibility: unexpected,
    publication: unexpected,
  });
  assert.deepEqual(await configs.read(actor, productId, Promise.resolve(product)), { product, config: null });
  await assert.rejects(configs.read(actor, productId, Promise.resolve(null)), ConfigProductNotFoundError);
});

test('#945: the editor view carries only whether publishing is allowed and why, never the Free decision internals', async () => {
  const { eligibility: result } = await eligibility({
    partner: async () => async () => ({ allowed: true, reason: null, singleProduct: true, staleFreeProduct: '999' }),
  });
  assert.deepEqual(result, { allowed: true, reason: null });
});

test('a new store still preparing is named in the editor view, from known state, with no further read', async () => {
  const preparing = await eligibility({ storePreparingUntil: '2026-12-13T17:14:27.000Z' });
  assert.equal(preparing.view.storePreparingUntil, '2026-12-13T17:14:27.000Z');
  assert.deepEqual(preparing.eligibility, { allowed: true, reason: null }, 'Eligibility is unchanged');
  assert.deepEqual(preparing.calls.filter((call) => !call.startsWith('db:')).sort(), [
    'currency',
    'partner',
    'preparing',
  ]);
  const ready = await eligibility({ storePreparingUntil: null });
  assert.equal('storePreparingUntil' in ready.view, false);
});

test('the publish review learns the wait of a store or product that cannot be published yet', async () => {
  const known = '2026-12-13T17:14:27.000Z';
  const later = '2026-12-13T17:40:00.000Z';
  for (const [store, fenced, expected] of [
    [null, null, null],
    [known, null, known],
    [null, later, later],
    [known, later, later],
  ] as const) {
    let prepared = false;
    const configs = createMerchantConfigService({
      core: fixtureCore({
        transactions: { run: async (work: (tx: never) => unknown) => work({} as never) },
        tenants: {
          lockActiveAuthorizationScope: async () => ({
            shopId: actor.tenantShopId,
            shopDomain: actor.shop,
            shopifyShopId: '1',
            installationGeneration: '1',
            authorizationGeneration: '11111111-1111-4111-8111-111111111111',
            authorizationEpoch: 0,
          }),
        },
        leftoverProductFields: {
          fencedUntil: async (_tx: unknown, _shop: string, number: string) => {
            assert.equal(number, '111');
            return fenced ? new Date(fenced) : null;
          },
        },
      } as never),
      catalog: { get: unexpected, shopCurrency: unexpected, identity: unexpected },
      eligibility: unexpected,
      readEligibility: unexpected,
      publication: unexpected,
      prepareDraft: async () => {
        prepared = true;
      },
      // The store's wait is known only once its check ran.
      storePreparingUntil: () => (prepared ? store : null),
    });
    assert.equal(await configs.preparingUntil(actor, productId), expected);
    assert.ok(prepared);
  }
});
