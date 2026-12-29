type BoundSubscription = ActiveSubscriptionSnapshot & { tenantShopId: string; installationGeneration: string };

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import type { EntitlementPolicyConfig } from '@insignia/application';
import { BillingViewSchema, type StoreSwitches } from '@insignia/contracts';
import { reportProcessErrors } from '@insignia/observability';
import { type ActiveSubscriptionSnapshot, PartnerSubscriptionError } from '@insignia/shopify';
import { build } from 'esbuild';
import { PRODUCTION } from '../../../../scripts/release/profile-fixture.mts';
import { createMerchantBillingReader } from '../../src/server/admin/billing.ts';
import { byPlan } from '../http-fixtures.mts';
import { adminActor, adminServices } from './support/fixtures.mts';

const at = new Date('2026-10-17T10:00:00Z');
const actor = adminActor({
  shop: 'example.myshopify.com',
  shopId: 'gid://shopify/Shop/1',
  tenantShopId: 'tenant',
  installationGeneration: '1',
});
const policy: EntitlementPolicyConfig = {
  policyVersion: 'lean',
  maxAgeMs: 300000,
  plans: [
    {
      billing: 'recurring-only',
      planHandle: 'standard',
      policyId: 'lean-standard',
      features: ['configure'],
    },
  ],
};
function snapshot(extra: Partial<BoundSubscription> = {}): BoundSubscription {
  return {
    schemaVersion: 'm4-active-subscription-v1',
    sourceApiVersion: '2026-07',
    appId: 'gid://shopify/App/2',
    shopId: actor.shopId,
    tenantShopId: actor.tenantShopId,
    installationGeneration: '1',
    observedAt: at.toISOString(),
    active: true,
    billingPeriod: 'EVERY_30_DAYS',
    cancelAtEndOfCycle: false,
    trialEndsAt: '2026-10-31T08:54:46.000Z',
    currentBillingCycle: null,
    items: [
      {
        handle: 'standard',
        price: { kind: 'flat', providerTypename: 'FlatRatePrice', currency: 'USD', amount: '0.00', active: false },
        usage: null,
        discount: null,
      },
    ],
    pendingUpdate: null,
    ...extra,
  };
}
function reader(source: BoundSubscription, current: () => Promise<unknown> = async () => {}) {
  return createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy,
    now: () => at,
    switches: async () => byPlan,
    current: async () => {
      await current();
    },
    read: async () => source,
  });
}
test('merchant sees authoritative trial and zero provider price separately from nominal Standard terms', async () => {
  const phases: string[] = [];
  const result = await reader(snapshot(), async () => phases.push('current'))(actor);
  assert.deepEqual(phases, ['current', 'current']);
  assert.equal(result.status, 'trial');
  assert.equal(result.trialEndsAt, '2026-10-31T08:54:46.000Z');
  assert.deepEqual(result.recurringPrice, { amount: '0.00', currency: 'USD', billingPeriod: 'EVERY_30_DAYS' });
  assert.deepEqual(result.standardPrice, { amount: '49.99', currency: 'USD', intervalDays: 30 });
  assert.equal(result.newActionsAllowed, true);
  assert.equal(
    result.managementUrl,
    'https://admin.shopify.com/store/example/charges/insignia-staging-2/pricing_plans',
  );
  assert.equal(JSON.stringify(result).includes('standard"'), false, 'provider plan handles are not exposed');
});

test('a retained ended trial displays the actual current cycle without an expired active-trial row', async () => {
  const source = snapshot({
    trialEndsAt: '2026-10-01T00:00:00.000Z',
    currentBillingCycle: { startTime: '2026-10-01T00:00:00.000Z', endTime: '2026-10-31T00:00:00.000Z' },
  });
  const result = await reader(source)(actor);
  assert.equal(result.status, 'active');
  assert.equal(result.trialEndsAt, null);
  assert.deepEqual(result.currentCycle, source.currentBillingCycle);
  assert.equal(result.newActionsAllowed, true);
  assert.equal(source.trialEndsAt, '2026-10-01T00:00:00.000Z');
});
test('lifecycle display follows current provider boundaries without resetting trial or granting pending terms', async () => {
  const paid = snapshot({
    trialEndsAt: null,
    currentBillingCycle: { startTime: '2026-10-01T00:00:00.000Z', endTime: '2026-10-31T00:00:00.000Z' },
    cancelAtEndOfCycle: true,
    pendingUpdate: { billingPeriod: 'ANNUAL', itemHandles: ['standard'] },
  });
  const result = await reader(paid)(actor);
  assert.equal(result.status, 'active');
  assert.equal(result.scheduledCancellation, true);
  assert.equal(result.pendingChange, true);
  assert.equal(result.recurringPrice?.billingPeriod, 'EVERY_30_DAYS');
  assert.equal(result.newActionsAllowed, true);
  assert.deepEqual(result.currentCycle, paid.currentBillingCycle);
  for (const source of [
    snapshot({ observedAt: '2026-10-17T09:00:00.000Z' }),
    snapshot({ installationGeneration: '2' }),
    snapshot({ trialEndsAt: at.toISOString() }),
    snapshot({ items: [] }),
  ]) {
    const denied = await reader(source)(actor);
    assert.equal(denied.status, 'unavailable');
    assert.equal(denied.trialEndsAt, null);
    assert.equal(denied.recurringPrice, null);
    assert.equal(denied.newActionsAllowed, false);
  }
  const inactive = await reader(snapshot({ active: false, trialEndsAt: null, items: [], currentBillingCycle: null }))(
    actor,
  );
  assert.equal(inactive.status, 'inactive');
  assert.equal(inactive.newActionsAllowed, false);
});
test('annual development terms show the provider zero without a nominal plan price', async () => {
  const result = await reader(snapshot({ billingPeriod: 'ANNUAL' }))(actor);
  assert.equal(result.status, 'trial');
  assert.equal(result.newActionsAllowed, true);
  assert.equal(result.developmentTerms, true);
  assert.deepEqual(result.recurringPrice, { amount: '0.00', currency: 'USD', billingPeriod: 'ANNUAL' });
  assert.equal(result.standardPrice, null);
});

test('billing identifies the effective Pro plan while a downgrade to Free is pending', async () => {
  const source = snapshot({
    items: [{ ...snapshot().items[0]!, handle: 'insignia-pro' }],
    pendingUpdate: { billingPeriod: 'EVERY_30_DAYS', itemHandles: ['insignia-free'] },
  });
  const result = await createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy: {
      ...policy,
      plans: [
        { ...policy.plans[0]!, planHandle: 'insignia-pro', policyId: 'pro' },
        { ...policy.plans[0]!, planHandle: 'insignia-free', policyId: 'free' },
      ],
    },
    now: () => at,
    switches: async () => byPlan,
    current: async () => {},
    read: async () => source,
  })(actor);
  assert.equal(result.plan?.name, 'Insignia Pro');
  assert.equal(result.plan?.monthlyAmount, '69.99');
  assert.equal(result.pendingPlan?.name, 'Insignia Free');
  assert.equal(result.pendingChange, true);
  assert.equal(result.newActionsAllowed, true);
});

test('#1332: billing says which products the plans keep for sale, from stored facts only', async () => {
  const base = policy.plans[0]!;
  const asked: [number, boolean][] = [];
  const published = Array.from({ length: 60 }, (_, index) => String(index + 1));
  let stored = { productIds: ['1', '2', '3'], freedIds: [] as string[], chosen: false };
  let ended = 0;
  const view = (
    current: string,
    pending: string | null,
    extra: Partial<ReturnType<typeof snapshot>> = {},
    by = actor,
  ) =>
    createMerchantBillingReader({
      appId: 'gid://shopify/App/2',
      appHandle: 'insignia-staging-2',
      policy: {
        ...policy,
        plans: [
          { ...base, planHandle: 'insignia-pro', policyId: 'pro' },
          { ...base, planHandle: 'insignia-free', policyId: 'free', features: ['m5.one-product'] },
          {
            ...base,
            planHandle: 'three',
            policyId: 'three',
            includedProducts: 3,
            name: 'Insignia Three',
            monthlyAmount: '9.99',
          },
          { ...base, planHandle: 'open', policyId: 'open', name: 'Insignia Open', monthlyAmount: '0.00' },
        ],
      },
      now: () => at,
      switches: async () => byPlan,
      current: async () => {},
      read: async () =>
        snapshot({
          items: [{ ...snapshot().items[0]!, handle: current }],
          pendingUpdate: pending ? { billingPeriod: 'EVERY_30_DAYS', itemHandles: [pending] } : null,
          ...extra,
        }),
      products: {
        included: async (_actor, places, inForce) => {
          asked.push([places, inForce]);
          return stored;
        },
        endChoices: async (_actor, places, seenAt) => {
          assert.equal(places, ended ? 3 : null);
          assert.equal(seenAt, snapshot().observedAt);
          ended++;
        },
        published: async () => published,
      },
      timeZone: () => 'Europe/Amsterdam',
    })(by);
  const three = { places: 3, productIds: ['1', '2', '3'], outside: 57, chosen: false, deleted: false };
  const now = await view('three', null);
  assert.deepEqual(now.plan, { name: 'Insignia Three', monthlyAmount: '9.99' });
  assert.deepEqual(now.includedProducts, {
    published: 60,
    canChoose: false,
    current: three,
    next: null,
  });
  assert.equal(now.timeZone, 'Europe/Amsterdam');
  assert.deepEqual(BillingViewSchema.parse(now), now);
  stored = { ...stored, chosen: true };
  const owner = { ...actor, canEdit: true, isAccountOwner: true };
  const coming = await view('insignia-pro', 'three', {}, owner);
  assert.equal(coming.includedProducts?.canChoose, true);
  assert.equal(coming.includedProducts?.current, null);
  assert.deepEqual(coming.includedProducts?.next, { ...three, chosen: true, startsAt: '2026-10-31T08:54:46.000Z' });
  const cycle = { startTime: '2026-10-01T00:00:00.000Z', endTime: '2026-11-01T00:00:00.000Z' };
  const yearly = await view('insignia-pro', null, {
    trialEndsAt: null,
    currentBillingCycle: cycle,
    pendingUpdate: { billingPeriod: 'ANNUAL', itemHandles: ['three'] },
  });
  assert.equal(yearly.includedProducts?.next?.startsAt, cycle.endTime);
  const smaller = await view('three', 'insignia-free');
  assert.deepEqual([smaller.includedProducts?.current?.places, smaller.includedProducts?.next?.places], [3, 1]);
  stored = { productIds: ['1'], freedIds: ['945'], chosen: true };
  assert.equal((await view('three', null)).includedProducts?.current?.deleted, true);
  assert.deepEqual(asked, [
    [3, true],
    [3, false],
    [3, false],
    [3, true],
    [1, false],
    [3, true],
  ]);
  await view('open', 'unknown');
  assert.equal(ended, 0);
  const open = await view('open', 'insignia-pro');
  assert.deepEqual(['includedProducts' in open, open.timeZone], [false, 'Europe/Amsterdam']);
  const none = await view('three', 'three', { active: false, items: [], trialEndsAt: null, currentBillingCycle: null });
  assert.equal(none.status, 'inactive');
  assert.deepEqual(none.includedProducts, {
    published: 60,
    canChoose: false,
    current: null,
    next: null,
  });
  const unknown = await view('three', 'three', { observedAt: '2020-01-01T00:00:00.000Z' });
  assert.equal(unknown.status, 'unavailable');
  assert.equal('includedProducts' in unknown, false);
  assert.equal(asked.length, 6);
  assert.equal(ended, 1, 'only where everything fits');
  stored = { productIds: published, freedIds: [], chosen: true };
  await view('three', null);
  assert.equal(ended, 2);
  await view('three', 'insignia-free');
  assert.equal(ended, 2, 'the choice for the coming plan stays');
});

test('installation change during provider observation rejects the entire display', async () => {
  let calls = 0;
  await assert.rejects(
    reader(snapshot(), async () => {
      if (++calls === 2) throw new Error('installation changed');
    })(actor),
    /installation changed/,
  );
});
test('a failed Shopify subscription lookup keeps the current merchant’s plan link without granting access', async () => {
  let checks = 0;
  let authorityFailure: Error | null = null;
  const billing = createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy,
    now: () => at,
    switches: async () => byPlan,
    current: async () => {
      if (++checks % 2 === 0 && authorityFailure) throw authorityFailure;
    },
    read: async () => {
      throw new PartnerSubscriptionError('network_or_timeout');
    },
  });
  const result = await billing(actor);
  assert.equal(checks, 2);
  assert.deepEqual(result, {
    status: 'unavailable',
    observedAt: null,
    trialEndsAt: null,
    currentCycle: null,
    scheduledCancellation: false,
    pendingChange: false,
    newActionsAllowed: false,
    standardPrice: null,
    recurringPrice: null,
    developmentTerms: false,
    managementUrl: 'https://admin.shopify.com/store/example/charges/insignia-staging-2/pricing_plans',
  });
  for (const message of ['installation changed', 'online staff grant unavailable']) {
    authorityFailure = new Error(message);
    await assert.rejects(billing(actor), authorityFailure);
  }
  assert.equal(checks, 6);
});
test('zero recurring terms of a recognized plan are development terms on any shop; a priced plan is not', async () => {
  const rewrite = { ...actor, shop: 'development-example.myshopify.com', shopId: 'gid://shopify/Shop/3' };
  const read = createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy,
    now: () => at,
    switches: async () => byPlan,
    current: async () => {},
    read: async () => snapshot({ shopId: rewrite.shopId }),
  });
  const result = await read(rewrite);
  assert.equal(result.developmentTerms, true);
  assert.equal(result.newActionsAllowed, true);
  assert.equal(
    result.managementUrl,
    'https://admin.shopify.com/store/development-example/charges/insignia-staging-2/pricing_plans',
  );
  const priced = snapshot({
    items: [
      {
        handle: 'standard',
        price: { kind: 'flat', providerTypename: 'FlatRatePrice', currency: 'USD', amount: '49.99', active: true },
        usage: null,
        discount: null,
      },
    ],
  });
  assert.equal((await reader(priced)(actor)).developmentTerms, false);
  assert.equal((await reader(snapshot({ items: [] }))(actor)).developmentTerms, false);
  assert.equal((await reader(snapshot())({ ...actor, shop: 'example.myshopify.com/evil' })).managementUrl, null);
});
test('normal production composition exposes the billing reader when existing provider policy is configured', async (t) => {
  const output = new URL('../../.astro/billing-production-composition.mjs', import.meta.url);
  await mkdir(new URL('../../.astro/', import.meta.url), { recursive: true });
  t.after(() => rm(output, { force: true }));
  await build({
    entryPoints: [new URL('../../src/server/admin/production.ts', import.meta.url).pathname],
    outfile: output.pathname,
    platform: 'node',
    format: 'esm',
    bundle: true,
    packages: 'external',
  });
  const { createProductionAdminServices } = await import(output.href);
  const services = createProductionAdminServices(
    {
      DATABASE_URL: 'postgresql://synthetic.invalid/db',
      SHOPIFY_CLIENT_ID: 'synthetic-client',
      SHOPIFY_CLIENT_SECRET: 'synthetic-secret',
      APP_URL: 'https://app.example',
      INSIGNIA_SHOPIFY_APP_ID: '2',
      INSIGNIA_RELEASE_PROFILE: PRODUCTION.name,
      INSIGNIA_PARTNER_ORGANIZATION_ID: '3',
      INSIGNIA_PARTNER_ACCESS_TOKEN: 'synthetic-partner',
      INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify(policy),
      INSIGNIA_M5_FEATURES_JSON: JSON.stringify({
        base: 'configure',
        required: 'configure',
        logoLater: 'configure',
        options: 'configure',
        pricing: 'configure',
      }),
    },
    {
      query: async () => {
        assert.fail('no database query during construction');
      },
    },
  );
  assert.equal(typeof services.billing, 'function');
});
test('the actual provider decoder feeds the authenticated annual billing response without exposing its raw financial identifiers', async () => {
  const { createActiveSubscriptionClient } = await import('@insignia/shopify');
  const { handleAdminRequest } = await import('../../src/server/admin/http.ts');
  let queries = 0;
  const provider = createActiveSubscriptionClient({
    now: () => at,
    transport: {
      query: async ({ query, variables }) => {
        queries++;
        assert.match(query, /^query ActiveSubscription/);
        assert.deepEqual(variables, { appId: 'gid://shopify/App/2', shopId: actor.shopId });
        return JSON.stringify({
          data: {
            activeSubscription: {
              app: { id: 'gid://shopify/App/2' },
              shop: { id: actor.shopId },
              billingPeriod: 'ANNUAL',
              cancelAtEndOfCycle: false,
              trialEndsAt: null,
              currentBillingCycle: { startTime: '2026-10-01T00:00:00Z', endTime: '2027-10-01T00:00:00Z' },
              pendingUpdate: { billingPeriod: 'EVERY_30_DAYS', items: [{ handle: 'standard' }] },
              items: [
                {
                  handle: 'standard',
                  price: { __typename: 'FlatRatePrice', active: true, currency: 'EUR', amount: '499.1234' },
                  discount: null,
                  usage: null,
                },
              ],
            },
          },
        });
      },
    },
  });
  const billing = createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy,
    now: () => at,
    switches: async () => byPlan,
    current: async () => {},
    read: async (current) => ({
      ...(await provider.read({ appId: 'gid://shopify/App/2', shopId: current.shopId })),
      tenantShopId: current.tenantShopId,
      installationGeneration: current.installationGeneration,
    }),
  });
  const response = await handleAdminRequest(
    new Request('https://app.example/api/admin/billing', { headers: { Authorization: 'Bearer synthetic' } }),
    adminServices({
      authenticate: async () => ({
        ...actor,
        staffId: 'staff',
        installationId: 'install',
        sessionId: 'session',
        expiresAtMs: Date.now() + 60000,
        canRead: true,
      }),
      billing,
    }),
    { kind: 'billing' },
  );
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.status, 'active');
  assert.equal(value.newActionsAllowed, true);
  assert.equal(value.developmentTerms, false);
  assert.equal(value.pendingChange, true);
  assert.deepEqual(value.currentCycle, {
    startTime: '2026-10-01T00:00:00.000Z',
    endTime: '2027-10-01T00:00:00.000Z',
  });
  assert.deepEqual(value.recurringPrice, { amount: '499.1234', currency: 'EUR', billingPeriod: 'ANNUAL' });
  assert.equal(value.standardPrice, null);
  assert.equal(queries, 1);
  assert.equal('items' in value, false);
  assert.equal('shopId' in value, false);
  assert.equal(JSON.stringify(value).includes('"standard"'), false);
});

test('every billing projection satisfies the shared browser contract', async () => {
  const plans = policy.plans[0]!;
  const tiered = createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy: {
      ...policy,
      plans: [
        { ...plans, planHandle: 'insignia-pro', policyId: 'pro', features: ['m5.production-tools'] },
        { ...plans, planHandle: 'insignia-free', policyId: 'free', features: ['m5.one-product'] },
      ],
    },
    now: () => at,
    switches: async () => byPlan,
    current: async () => {},
    read: async () =>
      snapshot({
        items: [{ ...snapshot().items[0]!, handle: 'insignia-pro' }],
        pendingUpdate: { billingPeriod: 'EVERY_30_DAYS', itemHandles: ['insignia-free'] },
      }),
    products: {
      included: async () => ({ productIds: ['9'], freedIds: [], chosen: true }),
      endChoices: async () => {},
      published: async () => ['8', '9'],
    },
    timeZone: () => null,
  });
  const failed = createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy,
    now: () => at,
    switches: async () => byPlan,
    current: async () => {},
    read: async () => {
      throw new PartnerSubscriptionError('network_or_timeout');
    },
  });
  const views = [
    await reader(snapshot())(actor),
    await reader(snapshot({ billingPeriod: 'ANNUAL' }))(actor),
    await reader(
      snapshot({
        trialEndsAt: null,
        currentBillingCycle: { startTime: '2026-10-01T00:00:00.000Z', endTime: '2026-10-31T00:00:00.000Z' },
        cancelAtEndOfCycle: true,
        pendingUpdate: { billingPeriod: 'ANNUAL', itemHandles: ['standard'] },
      }),
    )(actor),
    await reader(snapshot({ active: false, trialEndsAt: null, items: [], currentBillingCycle: null }))(actor),
    await reader(snapshot({ items: [] }))(actor),
    await tiered(actor),
    await failed(actor),
  ];
  for (const view of views) assert.deepEqual(BillingViewSchema.parse(view), view);
  assert.equal(views[5]?.productionTools, true);
  assert.equal(views[5]?.includedProducts?.next?.outside, 1);
  assert.equal(BillingViewSchema.safeParse({ ...views[0], recurringDiscount: null }).success, false);
});

test('only a plan that grants artwork after checkout reports it; without monthly plans the field is absent', async () => {
  const plan = policy.plans[0]!;
  const monthly = {
    ...policy,
    plans: [
      { ...plan, planHandle: 'insignia-free', policyId: 'free', features: ['m5.configure', 'm5.one-product'] },
      { ...plan, planHandle: 'insignia-standard', policyId: 'standard', features: ['m5.configure'] },
      { ...plan, planHandle: 'insignia-pro', policyId: 'pro', features: ['m5.configure', 'm5.logo-later'] },
    ],
  };
  const view = (source: () => Promise<BoundSubscription>) =>
    createMerchantBillingReader({
      appId: 'gid://shopify/App/2',
      appHandle: 'insignia-staging-2',
      policy: monthly,
      now: () => at,
      switches: async () => byPlan,
      current: async () => {},
      read: source,
    })(actor);
  const on = async (handle: string) =>
    (await view(async () => snapshot({ items: [{ ...snapshot().items[0]!, handle }] }))).logoLater;
  assert.equal(await on('insignia-free'), false);
  assert.equal(await on('insignia-standard'), false);
  assert.equal(await on('insignia-pro'), true);
  assert.equal('logoLater' in (await reader(snapshot())(actor)), false);
  const pro = { items: [{ ...snapshot().items[0]!, handle: 'insignia-pro' }] };
  for (const unknown of [
    await view(async () => snapshot({ ...pro, observedAt: '2026-10-17T09:00:00Z' })),
    await view(async () => snapshot({ items: [{ ...snapshot().items[0]!, handle: 'insignia-legacy' }] })),
    await view(async () => {
      throw new PartnerSubscriptionError('network_or_timeout');
    }),
  ]) {
    assert.equal('logoLater' in unknown, false, JSON.stringify(unknown));
    assert.equal(unknown.productionTools, false);
  }
});

test('billing shows what the switches give, under the name and price of the plan alone', async () => {
  const base = policy.plans[0]!;
  const ended: (number | null)[] = [];
  const view = async (current: string, exceptions: StoreSwitches['exceptions'], pending: string | null = null) => {
    const result = await createMerchantBillingReader({
      appId: 'gid://shopify/App/2',
      appHandle: 'insignia-staging-2',
      policy: {
        ...policy,
        plans: [
          {
            ...base,
            planHandle: 'insignia-pro',
            policyId: 'pro',
            features: ['m5.logo-later', 'm5.production-tools'],
          },
          { ...base, planHandle: 'insignia-free', policyId: 'free', features: ['m5.one-product'] },
        ],
      },
      now: () => at,
      switches: async () => ({ ...byPlan, exceptions }),
      current: async () => {},
      read: async () =>
        snapshot({
          items: [{ ...snapshot().items[0]!, handle: current }],
          pendingUpdate: pending ? { billingPeriod: 'EVERY_30_DAYS', itemHandles: [pending] } : null,
        }),
      products: {
        included: async (_actor, places) => ({
          productIds: ['1', '2', '3'].slice(0, places),
          freedIds: [],
          chosen: false,
        }),
        endChoices: async (_actor, places) => void ended.push(places),
        published: async () => ['1', '2'],
      },
    })(actor);
    assert.deepEqual(BillingViewSchema.parse(result), result);
    const { plan, productionTools, setupCopy, logoLater, includedProducts } = result;
    return {
      plan: plan?.name,
      tools: [productionTools, setupCopy, logoLater],
      places: [includedProducts?.current?.places, includedProducts?.next?.places],
    };
  };
  const only = (allowed: boolean, endsAt: string | null = null) => ({ allowed, places: null, endsAt });
  const products = (places: number | null, endsAt: string | null = null) => ({
    'included-products': { allowed: true, places, endsAt },
  });
  const free = { plan: 'Insignia Free', tools: [false, false, false], places: [1, undefined] };
  const pro = { plan: 'Insignia Pro', tools: [true, true, true], places: [undefined, undefined] };
  assert.deepEqual(await view('insignia-free', {}), free);
  assert.deepEqual(await view('insignia-pro', {}), pro);
  assert.deepEqual(await view('insignia-free', { 'm5.copy-setup': only(true) }), {
    ...free,
    tools: [false, true, false],
  });
  assert.deepEqual(await view('insignia-pro', { 'm5.copy-setup': only(false) }), {
    ...pro,
    tools: [true, false, true],
  });
  assert.deepEqual(await view('insignia-pro', products(1)), { ...pro, places: [1, undefined] });
  assert.deepEqual(ended.splice(0), [null, null]);

  // The day a coming plan starts (31 October) decides which switches count for it.
  assert.deepEqual(await view('insignia-pro', products(2), 'insignia-free'), { ...pro, places: [2, 2] });
  assert.deepEqual(await view('insignia-pro', products(2, '2026-10-30T00:00:00.000Z'), 'insignia-free'), {
    ...pro,
    places: [2, 1],
  });
  assert.deepEqual(ended.splice(0), [2], 'the owner\u2019s choice for the coming plan stays');

  // An end means that fewer places are coming, so a choice made earlier must survive.
  assert.deepEqual(await view('insignia-free', products(null, '2026-12-31T00:00:00.000Z')), {
    ...free,
    places: [undefined, undefined],
  });
  assert.deepEqual(await view('insignia-free', products(2, '2026-12-31T00:00:00.000Z')), {
    ...free,
    places: [2, undefined],
  });
  assert.deepEqual(ended, []);
  await view('insignia-free', products(null));
  await view('insignia-free', products(2));
  assert.deepEqual(ended, [null, 2]);
});

test('a refused read from Shopify is reported with its store, whose statistics choice decides; no answer is not', async () => {
  let failure: PartnerSubscriptionError['kind'] = 'network_or_timeout';
  const reports: { value: string; shopId?: string | undefined }[] = [];
  const usage = { enabled: true, track() {}, countDesigner() {}, stop: async () => {} };
  const before = process.listeners('uncaughtException');
  reportProcessErrors({ ...usage, reportError: (report) => void reports.push(report) }, 'server');
  for (const listener of process.listeners('uncaughtException'))
    if (!before.includes(listener)) process.off('uncaughtException', listener);
  const tenantShopId = randomUUID();
  const billing = createMerchantBillingReader({
    appId: 'gid://shopify/App/2',
    appHandle: 'insignia-staging-2',
    policy,
    now: () => at,
    switches: async () => byPlan,
    current: async () => {},
    read: async () => {
      throw new PartnerSubscriptionError(failure);
    },
  });
  assert.equal((await billing({ ...actor, tenantShopId })).status, 'unavailable');
  assert.equal(reports.length, 0);
  failure = 'auth_or_permission';
  assert.equal((await billing({ ...actor, tenantShopId })).status, 'unavailable');
  assert.deepEqual(
    reports.map(({ value, shopId }) => [value.split(' ')[0], shopId]),
    [['admin_request_failed', tenantShopId]],
  );
});
