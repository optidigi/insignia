import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  bindProviderSubscription,
  EntitlementObservationUnavailableError,
  type QuoteEntitlement,
} from '@insignia/application';
import type { StoreSwitches } from '@insignia/contracts';
import { releaseCartCapacity } from '@insignia/contracts';
import { type ActiveSubscriptionSnapshot, PartnerSubscriptionError } from '@insignia/shopify';
import { PRODUCTION } from '../../../scripts/release/profile-fixture.mts';
import { createBuyerBootstrap } from '../src/server/buyer/bootstrap.ts';
import { createProductionBuyerServices, type ProductionBuyerInputs } from '../src/server/buyer/production.ts';
import {
  createSubscriptionCache,
  LAST_GOOD_ANSWER_MS,
  SUBSCRIPTION_CACHE_MS,
  SUBSCRIPTION_CACHE_SHOPS,
  type SubscriptionTarget,
} from '../src/server/buyer/subscription-cache.ts';
import { webObservability } from '../src/server/observability.ts';
import { createQuoteAuthorityPorts } from '../src/server/quote-composition.ts';
import { buyerEnvironment, byPlan, coreFixture, effectiveRevision, required } from './http-fixtures.mts';

const HOUR = 3_600_000;
const START = Date.parse('2026-12-01T00:00:00.000Z');
const TARGET: SubscriptionTarget = {
  appId: 'gid://shopify/App/7',
  shopId: 'gid://shopify/Shop/9',
  tenantShopId: '11111111-1111-4111-8111-111111111111',
  installationGeneration: '1',
};
const noAnswer = () => new PartnerSubscriptionError('network_or_timeout');

function snapshot(target: { appId: string; shopId: string }, at: number, active: boolean, paidUntil: number) {
  return {
    schemaVersion: 'm4-active-subscription-v1',
    sourceApiVersion: '2026-07',
    appId: target.appId,
    shopId: target.shopId,
    observedAt: new Date(at).toISOString(),
    active,
    billingPeriod: active ? 'EVERY_30_DAYS' : null,
    cancelAtEndOfCycle: false,
    trialEndsAt: null,
    currentBillingCycle: active
      ? { startTime: new Date(START - 24 * HOUR).toISOString(), endTime: new Date(paidUntil).toISOString() }
      : null,
    items: active
      ? [
          {
            handle: 'insignia-pro',
            price: { kind: 'flat', providerTypename: 'FlatRatePrice', active: true, currency: 'USD', amount: '1.00' },
            discount: null,
            usage: null,
          },
        ]
      : [],
    pendingUpdate: null,
  } satisfies ActiveSubscriptionSnapshot;
}

function shopify() {
  const state = {
    now: START,
    reads: 0,
    used: [] as SubscriptionTarget[],
    paidUntil: START + 700 * HOUR,
    answer: 'paid' as 'paid' | 'not paid' | Error,
  };
  const read = createSubscriptionCache(
    async (target) => {
      state.reads++;
      await new Promise((resolve) => setImmediate(resolve));
      if (state.answer instanceof Error) throw state.answer;
      return snapshot(target, state.now, state.answer === 'paid', state.paidUntil);
    },
    65_000,
    () => state.now,
    (target) => state.used.push(target),
  );
  return { state, read };
}

test('a failed read gives back the last good answer with its real time, and asks again after 60 s', async () => {
  const { state, read } = shopify();
  const good = await read(TARGET);
  state.answer = noAnswer();
  state.now += SUBSCRIPTION_CACHE_MS;
  assert.deepEqual(await Promise.all([read(TARGET), read(TARGET)]), [good, good]);
  assert.equal(state.reads, 2, 'shoppers at the same moment share one failed try');
  assert.equal(state.used.length, 2, 'each use is reported');
  state.now += SUBSCRIPTION_CACHE_MS - 1;
  assert.equal(await read(TARGET), good);
  assert.equal(state.reads, 2, 'no new try within 60 s of the failure');
  assert.equal(state.used.length, 3);
  state.answer = 'paid';
  state.now += 1;
  const next = await read(TARGET);
  assert.equal(next.observedAt, new Date(state.now).toISOString());
  assert.equal(state.reads, 3);
  assert.equal(state.used.length, 3, 'a new answer is not reported');
});

test('after 24 hours the failure is back, also between two tries', async () => {
  const { state, read } = shopify();
  const good = await read(TARGET);
  state.answer = noAnswer();
  state.now = START + LAST_GOOD_ANSWER_MS - 1;
  assert.equal(await read(TARGET), good);
  state.now += 1;
  await assert.rejects(read(TARGET), state.answer);
  assert.equal(state.reads, 3, 'an answer of 24 hours is not reused while waiting for the next try');
  state.now = START + HOUR;
  await assert.rejects(read(TARGET), state.answer, 'the old answer is forgotten');
});

test('"not paid" replaces a good answer for good; a later failure brings nothing back', async () => {
  for (const refusal of ['not paid', new PartnerSubscriptionError('shop_not_found')] as const) {
    const { state, read } = shopify();
    await read(TARGET);
    state.answer = noAnswer();
    state.now += SUBSCRIPTION_CACHE_MS;
    assert.equal((await read(TARGET)).active, true);
    state.answer = refusal;
    state.now += SUBSCRIPTION_CACHE_MS;
    if (refusal === 'not paid') assert.equal((await read(TARGET)).active, false);
    else await assert.rejects(read(TARGET), refusal);
    state.answer = noAnswer();
    state.now += SUBSCRIPTION_CACHE_MS;
    await assert.rejects(read(TARGET), state.answer);
    assert.equal(state.used.length, 1);
  }
});

test('without an earlier answer a failure stays a failure, and is not remembered', async () => {
  const { state, read } = shopify();
  state.answer = noAnswer();
  await assert.rejects(read(TARGET), state.answer);
  await assert.rejects(read(TARGET), state.answer);
  assert.equal(state.reads, 2);
  assert.equal(state.used.length, 0);
});

test('an answer never serves another app, shop or installation', async () => {
  const { state, read } = shopify();
  await read(TARGET);
  state.answer = noAnswer();
  for (const other of [
    { appId: 'gid://shopify/App/8' },
    { shopId: 'gid://shopify/Shop/10' },
    { tenantShopId: '22222222-2222-4222-8222-222222222222' },
    { installationGeneration: '2' },
  ]) {
    await assert.rejects(read({ ...TARGET, ...other }), state.answer, JSON.stringify(other));
    state.now += SUBSCRIPTION_CACHE_MS;
    await assert.rejects(read({ ...TARGET, ...other }), state.answer, JSON.stringify(other));
    state.now = START;
  }
  assert.equal(state.used.length, 0);
});

test('memory holds a fixed number of shops; the shop answered longest ago is forgotten first', async () => {
  const { state, read } = shopify();
  const shop = (index: number) => ({ ...TARGET, shopId: `gid://shopify/Shop/${100 + index}` });
  for (let index = 0; index < SUBSCRIPTION_CACHE_SHOPS; index++) await read(shop(index));
  state.now += SUBSCRIPTION_CACHE_MS;
  await read(shop(0));
  await read(shop(SUBSCRIPTION_CACHE_SHOPS));
  state.answer = noAnswer();
  state.now += SUBSCRIPTION_CACHE_MS;
  await assert.rejects(read(shop(1)), state.answer);
  for (const kept of [0, 2, SUBSCRIPTION_CACHE_SHOPS]) assert.equal((await read(shop(kept))).active, true);
  for (let index = 0; index < 50; index++)
    await assert.rejects(read(shop(SUBSCRIPTION_CACHE_SHOPS + 1 + index)), state.answer);
  assert.equal((await read(shop(3))).active, true);
});

function shopperChecks() {
  const { state, read } = shopify();
  const store: { switches: StoreSwitches | Error; asked: number[] } = { switches: byPlan, asked: [] };
  const secret = 'synthetic-private-capability';
  const installation = { generation: '1', active: true };
  const scope = () => ({
    shopId: TARGET.tenantShopId,
    installationGeneration: installation.generation,
    shopifyShopId: '9',
    shopDomain: 'buyer.myshopify.com',
    authorizationGeneration: TARGET.tenantShopId,
    authorizationEpoch: 1,
  });
  const current = async (input: { shopId: string; installationGeneration: string }) =>
    installation.active &&
    input.shopId === TARGET.tenantShopId &&
    input.installationGeneration === installation.generation
      ? scope()
      : null;
  const core = coreFixture({
    tenants: {
      getShopByDomain: async () => ({ ...scope(), currentGeneration: installation.generation }),
      getCurrentAdminInstallation: async () => ({
        active: installation.active,
        generation: installation.generation,
        externalInstallationId: null,
      }),
      getActiveAuthorizationScope: current,
      getActiveProviderScope: async (input) => {
        const found = await current(input);
        return found && { ...found, externalInstallationId: null };
      },
    },
    storeSwitches: {
      read: async (shopId) => {
        assert.equal(shopId, TARGET.tenantShopId);
        if (store.switches instanceof Error) throw store.switches;
        return store.switches;
      },
    },
    includedProducts: {
      read: async (_scope, places) => {
        store.asked.push(places);
        return { productIds: ['123', '124', '125'].slice(0, places - 1), freedIds: [], chosen: false };
      },
    },
    acceptedQuotes: { getEffective: async () => effectiveRevision() },
    configs: {
      getRevisionGeometry: async () => ({
        version: 'm5-geometry-v1',
        contentHash: 'a'.repeat(64),
        mode: 'required',
        value: {
          version: 'm5-geometry-v1',
          views: [
            { id: 'front', image: { revisionId: 'photo', width: 10, height: 10 }, variantImages: [], placements: [] },
          ],
          steps: [],
        },
      }),
      getRevisionPresentation: async () => ({}),
    } as never,
  });
  const entitlementPolicy: ProductionBuyerInputs['entitlementPolicy'] = {
    policyVersion: 'synthetic',
    maxAgeMs: 65_000,
    plans: [{ billing: 'recurring-only', planHandle: 'insignia-pro', policyId: 'pro', features: ['m5.logo-later'] }],
  };
  const tenant = () => ({ ...scope(), shopifyShopGid: TARGET.shopId });
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected read');
  };
  const credentials = { acquire: async () => ({ kind: 'missing' as const }) };
  const clock = () => new Date(state.now);
  const services = createProductionBuyerServices({
    core,
    env: {
      SHOPIFY_CLIENT_ID: 'synthetic-app-key',
      SHOPIFY_CLIENT_SECRET: secret,
      APP_URL: 'https://app.invalid',
      ARTWORK_PROXY_PATH_PREFIX: '/apps/insignia',
      INSIGNIA_SHOPIFY_APP_ID: '7',
      INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
    },
    signer: { sign: unused, provision: unused, authorizationSigner: () => ({ signLineSet: unused }) },
    entitlementPolicy,
    credentials,
    readSubscription: read,
    clock,
    maxObservationAgeMs: 30_000,
    releaseProfile: { functions: PRODUCTION.functions, maxLineFlags: 1, maxLines: 32 },
  });
  const open = async () => {
    const values = {
      shop: 'buyer.myshopify.com',
      timestamp: String(Math.floor(Date.now() / 1000)),
      path_prefix: '/apps/insignia',
      productId: '123',
    };
    const query = new URLSearchParams(values);
    const message = Object.entries(values)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join('');
    query.set('signature', createHmac('sha256', secret).update(message).digest('hex'));
    const failure = await services.config(new Request(`https://app.invalid/v1/config?${query}`)).then(
      (value) => assert.fail(`stops at the catalog, not ${JSON.stringify(value)}`),
      (error: Error & { code?: string }) => error,
    );
    if (failure.message === 'Buyer catalog credential unavailable') return 'allowed';
    return failure.code ?? failure.name;
  };
  const ports = createQuoteAuthorityPorts({
    core,
    appId: TARGET.appId,
    entitlementPolicy,
    readSubscription: read,
    credentials,
    catalogTransport: { execute: unused },
    storeConversions: unused,
    signing: { keyId: 1, signer: { signLineSet: unused } },
    maxLineFlags: 1,
    cartCapacity: releaseCartCapacity(32),
    readiness: { assertReady: unused },
    clock,
  });
  const quote = async () => {
    let value: QuoteEntitlement;
    try {
      value = await ports.entitlement.getFresh(tenant());
    } catch (error) {
      return error instanceof Error ? error.name : 'unknown';
    }
    if (value.freshness !== 'fresh') return EntitlementObservationUnavailableError.name;
    return value.qualifyingUsageDisposition === 'NOT_METERED' ? 'allowed' : 'ENTITLEMENT_DENIED';
  };
  const both = async () => [await open(), await quote()];
  return { state, store, installation, both, core, open, price: () => ports.entitlement.getFresh(tenant()) };
}
const ALLOWED = ['allowed', 'allowed'];
const DENIED = ['ENTITLEMENT_DENIED', 'ENTITLEMENT_DENIED'];
const NO_ANSWER = ['PartnerSubscriptionError', 'PartnerSubscriptionError'];

test('a shopper can open and order during a failure until 24 hours after the last answer', async () => {
  const { state, both } = shopperChecks();
  assert.deepEqual(await both(), ALLOWED);
  state.answer = noAnswer();
  for (const age of [SUBSCRIPTION_CACHE_MS, HOUR, 12 * HOUR, LAST_GOOD_ANSWER_MS - 1]) {
    state.now = START + age;
    assert.deepEqual(await both(), ALLOWED, String(age));
  }
  state.now = START + LAST_GOOD_ANSWER_MS;
  assert.deepEqual(await both(), NO_ANSWER);
});

test('"not paid" stops both shopper checks at once, and a later failure does not undo it', async () => {
  const { state, both } = shopperChecks();
  assert.deepEqual(await both(), ALLOWED);
  state.answer = 'not paid';
  state.now += SUBSCRIPTION_CACHE_MS;
  assert.deepEqual(await both(), DENIED);
  state.answer = noAnswer();
  state.now += SUBSCRIPTION_CACHE_MS;
  assert.deepEqual(await both(), NO_ANSWER);
});

test('after the paid period or trial in the last answer there is no access, but the retryable failure', async () => {
  const { state, both } = shopperChecks();
  state.paidUntil = START + 2 * HOUR;
  assert.deepEqual(await both(), ALLOWED);
  state.answer = noAnswer();
  state.now = state.paidUntil - 1;
  assert.deepEqual(await both(), ALLOWED);
  state.now = state.paidUntil;
  assert.deepEqual(await both(), NO_ANSWER);
  state.paidUntil += 700 * HOUR;
  state.answer = 'paid';
  state.now += 2_000;
  assert.deepEqual(await both(), ALLOWED);
});

test('a failure just after the renewal is not held against a paying shop', async () => {
  const { state, both } = shopperChecks();
  state.paidUntil = START + 2 * HOUR;
  assert.deepEqual(await both(), ALLOWED);
  state.now = state.paidUntil + 1;
  state.answer = noAnswer();
  assert.deepEqual(await both(), NO_ANSWER);
  state.paidUntil += 700 * HOUR;
  state.answer = 'paid';
  state.now += 2_000;
  assert.deepEqual(await both(), ALLOWED);
});

test('a trial in the last answer ends the same way', async () => {
  let now = START,
    down = false;
  const trial = {
    ...snapshot(TARGET, START, true, 0),
    trialEndsAt: new Date(START + HOUR).toISOString(),
    currentBillingCycle: null,
  };
  const read = createSubscriptionCache(
    async () => {
      if (down) throw noAnswer();
      return trial;
    },
    65_000,
    () => now,
  );
  await read(TARGET);
  down = true;
  now = START + HOUR - 1;
  assert.equal(await read(TARGET), trial);
  now += 1;
  await assert.rejects(read(TARGET), PartnerSubscriptionError);
});

test('the last answer gives nothing after an uninstall, nor after a reinstall', async () => {
  const { state, installation, both, core } = shopperChecks();
  assert.deepEqual(await both(), ALLOWED);
  state.answer = noAnswer();
  state.now += HOUR;
  assert.deepEqual(await both(), ALLOWED);
  installation.active = false;
  const [open, quote] = await both();
  assert.ok(open !== 'allowed' && quote !== 'allowed', `${open} ${quote}`);
  await assert.rejects(
    bindProviderSubscription(snapshot(TARGET, state.now, true, state.paidUntil), TARGET, core.tenants),
    /tenant identity mismatch/,
  );
  installation.active = true;
  installation.generation = '2';
  assert.deepEqual(await both(), NO_ANSWER);
});

test('the Designer and the price follow a switch at once, also while the plan comes from memory', async () => {
  const { state, store, open, price } = shopperChecks();
  const places = (value: number | null, endsAt: string | null = null): StoreSwitches => ({
    ...byPlan,
    exceptions: { 'included-products': { allowed: true, places: value, endsAt } },
  });
  const both = async () => {
    const { allowsDeferredArtwork, includedProductIds } = await price();
    return [await open(), includedProductIds, allowsDeferredArtwork];
  };
  assert.deepEqual(await both(), ['allowed', undefined, true]);
  // One place holds none of these products here, two hold product 123.
  store.switches = places(1);
  assert.deepEqual(await both(), ['ENTITLEMENT_DENIED', [], true]);
  store.switches = places(2);
  assert.deepEqual(await both(), ['allowed', ['123'], true]);
  store.switches = places(null);
  assert.deepEqual(await both(), ['allowed', undefined, true]);
  store.switches = { ...byPlan, exceptions: { 'm5.logo-later': { allowed: false, places: null, endsAt: null } } };
  assert.deepEqual(await both(), ['allowed', undefined, false]);
  assert.equal(state.reads, 1);
  // Shopify doesn't answer: the switch still counts, and its end does too.
  store.switches = places(1, new Date(START + HOUR).toISOString());
  state.answer = noAnswer();
  state.now = START + HOUR - 1;
  assert.deepEqual(await both(), ['ENTITLEMENT_DENIED', [], true]);
  state.now += 1;
  assert.deepEqual(await both(), ['allowed', undefined, true]);
});

test('a switch gives a store without a paid plan nothing, and unreadable switches are not an answer', async () => {
  const { state, store, both } = shopperChecks();
  store.switches = {
    ...byPlan,
    testStore: true,
    audiences: { 'm5.logo-later': 'everyone' },
    exceptions: { 'included-products': { allowed: true, places: null, endsAt: null } },
  };
  state.answer = 'not paid';
  assert.deepEqual(await both(), DENIED);
  assert.deepEqual(store.asked, []);
  state.answer = 'paid';
  state.now += SUBSCRIPTION_CACHE_MS;
  store.switches = new Error('database');
  assert.deepEqual(await both(), ['Error', 'Error']);
});

test('the server asks Shopify with the app and shop only, and logs each use of the last answer', async (t) => {
  let now = new Date(START),
    composition: ProductionBuyerInputs | undefined,
    down = false;
  const lines: unknown[] = [];
  t.mock.method(webObservability.logger, 'warn', (...line: unknown[]) => lines.push(line));
  const core = coreFixture({ storePlans: { see: async () => null } });
  await createBuyerBootstrap(buyerEnvironment(), {
    clock: () => now,
    createCore: () => core,
    createServices: (input) => {
      composition = input;
      return {} as never;
    },
    fetchImpl: async (_url, init) => {
      assert.deepEqual(JSON.parse(String(required(init).body)).variables, {
        appId: TARGET.appId,
        shopId: TARGET.shopId,
      });
      if (down) return new Response('unavailable', { status: 503 });
      const { items, currentBillingCycle } = snapshot(TARGET, +now, true, START + 700 * HOUR);
      return Response.json({
        data: {
          activeSubscription: {
            app: { id: TARGET.appId },
            shop: { id: TARGET.shopId },
            billingPeriod: 'EVERY_30_DAYS',
            cancelAtEndOfCycle: false,
            trialEndsAt: null,
            currentBillingCycle,
            items: items.map(({ price, ...item }) => ({
              ...item,
              price: { __typename: price.providerTypename, active: true, currency: 'USD', amount: price.amount },
            })),
            pendingUpdate: null,
          },
        },
      });
    },
  });
  const { readSubscription } = required(composition);
  const good = await readSubscription(TARGET);
  assert.deepEqual(lines, []);
  down = true;
  now = new Date(START + HOUR);
  assert.equal(await readSubscription(TARGET), good);
  assert.equal(await readSubscription(TARGET), good);
  const line = [
    'buyer_last_subscription_used',
    { shopId: TARGET.tenantShopId, installationGeneration: TARGET.installationGeneration },
  ];
  assert.deepEqual(lines, [line, line]);
});
