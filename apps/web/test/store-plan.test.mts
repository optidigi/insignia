import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webObservability } from '../src/server/observability.ts';
import {
  costsMoney,
  keepStorePlan,
  lookAtStorePlan,
  startStorePlanLooks,
  stopsPayingAt,
} from '../src/server/store-plan.ts';

const flat = (amount: string) => ({
  kind: 'flat' as const,
  providerTypename: 'FlatRatePrice' as const,
  active: true,
  currency: 'USD',
  amount,
});

/** Of a subscription that goes on. */
const goesOn = {
  cancelAtEndOfCycle: false,
  pendingUpdate: null,
  trialEndsAt: null,
  currentBillingCycle: { startTime: '2026-12-10T00:00:00.000Z', endTime: '2027-01-09T00:00:00.000Z' },
};

test('only an answer that names one of our plans, or none, is kept, and a change is reported', async () => {
  const seen: unknown[] = [];
  const tracked: unknown[] = [];
  let before: 'free' | null = null;
  const keep = (active: boolean, ...handles: string[]) =>
    keepStorePlan(
      {
        storePlans: {
          see: async (...input) => {
            seen.push(input);
            return before;
          },
        },
      },
      (...event) => tracked.push(event),
      'shop',
      {
        ...goesOn,
        active,
        observedAt: '2026-12-28T12:00:00.000Z',
        items: handles.map((handle) => ({ handle, price: flat('9.00'), discount: null })) as unknown as Parameters<
          typeof keepStorePlan
        >[3]['items'],
      },
    );
  await keep(true, 'insignia-free');
  await keep(true, 'another-plan');
  await keep(true, 'insignia-free', 'insignia-pro');
  await keep(false);
  assert.deepEqual(
    seen,
    [
      { plan: 'free', paid: true, stopsAt: null },
      { plan: 'none', paid: false, stopsAt: null },
    ].map((plan) => ['shop', plan, '2026-12-28T12:00:00.000Z']),
  );
  assert.deepEqual(tracked, []);
  before = 'free';
  await keep(true, 'insignia-pro');
  assert.deepEqual(tracked, [[{ shopId: 'shop' }, 'plan_changed', { from: 'free', to: 'pro' }]]);
});

test('a database that fails never fails the answer', async () => {
  await keepStorePlan({ storePlans: { see: () => Promise.reject(new Error('down')) } }, undefined, 'shop', {
    ...goesOn,
    active: false,
    items: [],
    observedAt: '2026-12-28T12:00:00.000Z',
  });
});

test('a plan costs money unless its price is zero or all of it is taken off for good', () => {
  const none = {
    amount: null,
    percentage: null,
    originalDiscountCycles: null,
    remainingDiscountCycles: null,
    discountEndsAt: null,
  };
  const costs = (amount: string, discount: Partial<typeof none> | Record<string, unknown> | null = null) =>
    costsMoney({ price: flat(amount), discount: discount && ({ ...none, ...discount } as typeof none) });
  assert.equal(costs('69.99'), true);
  assert.equal(costs('0.00'), false);
  for (const percentage of ['1.0', '100']) {
    assert.equal(costs('69.99', { percentage }), false, percentage);
    assert.equal(costs('69.99', { percentage, discountEndsAt: '2027-02-01T00:00:00.000Z' }), true);
    assert.equal(costs('69.99', { percentage, originalDiscountCycles: 3, remainingDiscountCycles: 2 }), true);
  }
  assert.equal(costs('69.99', { percentage: '0.5' }), true);
  assert.equal(costs('69.99', { percentage: '50' }), true);
  assert.equal(costs('69.99', { amount: '69.99' }), false);
  assert.equal(costs('69.99', { amount: '20.00' }), true);
});

test('a store stops paying when it cancelled or waits for Free, not when it waits for another plan', () => {
  const to = (...itemHandles: string[]) => ({
    ...goesOn,
    pendingUpdate: { billingPeriod: 'EVERY_30_DAYS' as const, itemHandles },
  });
  const end = goesOn.currentBillingCycle.endTime;
  assert.equal(stopsPayingAt(goesOn), null);
  assert.equal(stopsPayingAt({ ...goesOn, cancelAtEndOfCycle: true }), end);
  assert.equal(stopsPayingAt(to('insignia-free')), end);
  assert.equal(stopsPayingAt(to('insignia-standard')), null);
  assert.equal(stopsPayingAt(to('another-plan')), null);
});

test('a look reads only a claimed store, and a failure stays inside', async () => {
  const kept: unknown[] = [];
  const read: string[] = [];
  const look = (claimed: { shopId: string; shopGid: string } | null, fails = false) =>
    lookAtStorePlan(
      {
        storePlans: {
          claimLook: async () => claimed,
          see: async (shopId, plan) => {
            kept.push([shopId, plan]);
            return null;
          },
        },
      },
      async (shopGid) => {
        read.push(shopGid);
        if (fails) throw new Error('throttled');
        // A trial of a paid plan, as Shopify answers it.
        return {
          active: true,
          observedAt: '2026-12-28T12:00:00.000Z',
          cancelAtEndOfCycle: true,
          pendingUpdate: null,
          currentBillingCycle: null,
          trialEndsAt: '2027-01-10T12:00:00.000Z',
          items: [{ handle: 'insignia-pro', price: flat('69.99'), discount: null, usage: null }],
        } as unknown as Awaited<ReturnType<Parameters<typeof lookAtStorePlan>[1]>>;
      },
      undefined,
    );
  await look(null);
  assert.deepEqual(read, []);
  const shop = { shopId: 'shop', shopGid: 'gid://shopify/Shop/1' };
  await look(shop, true);
  assert.deepEqual(kept, []);
  await look(shop);
  assert.deepEqual(kept, [['shop', { plan: 'pro', paid: true, stopsAt: '2027-01-10T12:00:00.000Z' }]]);
});

test('a malformed Partner setting never stops web', (context) => {
  const warn = context.mock.method(webObservability.logger, 'warn', () => {});
  startStorePlanLooks({
    DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
    INSIGNIA_SHOPIFY_APP_ID: '1',
    INSIGNIA_PARTNER_ORGANIZATION_ID: 'not a number',
    INSIGNIA_PARTNER_ACCESS_TOKEN: 'synthetic',
  });
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments),
    [['store_plan_not_saved']],
  );
});
