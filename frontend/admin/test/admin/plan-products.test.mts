import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BillingView } from '@insignia/contracts';
import { limitingPlan, planProductState, planProductsMessage, planStartDay } from '../../src/shared/plan-products.ts';

// #1332: what Home, Products and the editor say about a plan with a limited number of customizable products.
type Included = NonNullable<BillingView['includedProducts']>;
const plan = (rest: Partial<NonNullable<Included['current']>> = {}) => ({
  places: 3,
  productIds: ['1', '2', '3'],
  outside: 57,
  chosen: false,
  deleted: false,
  ...rest,
});
const startsAt = '2027-01-14T09:00:00.000Z';
const view = (rest: Partial<Included> = {}, status: BillingView['status'] = 'active') => ({
  status,
  includedProducts: { published: 60, canChoose: true, current: null, next: null, ...rest },
});
const gid = (id: string) => `gid://shopify/Product/${id}`;

test('a coming plan is announced until it starts, also after the owner chose', () => {
  for (const chosen of [false, true]) {
    const next = { ...plan({ chosen }), startsAt };
    assert.deepEqual(planProductsMessage(view({ next })), { kind: 'limit', plan: next });
  }
});

test('a plan in force is announced until the owner chooses, and again when a chosen product was deleted', () => {
  const says = (rest: object) => planProductsMessage(view({ current: plan(rest) }))?.kind ?? null;
  assert.equal(says({}), 'limit');
  assert.equal(says({ chosen: true }), null);
  assert.equal(says({ chosen: true, deleted: true }), 'limit');
  assert.equal(says({ outside: 0 }), null, 'everything fits');
});

test('only a smaller coming plan counts: a bigger one leaves nothing out that is for sale now', () => {
  const bigger = { ...plan({ places: 25, outside: 35 }), startsAt };
  assert.equal(limitingPlan(view({ current: plan(), next: bigger }))?.places, 3);
  const smaller = { ...plan({ places: 1, productIds: ['1'], outside: 59 }), startsAt };
  assert.equal(limitingPlan(view({ current: plan(), next: smaller }))?.places, 1);
});

test('without a plan nothing is for sale; without an answer nothing is said', () => {
  assert.deepEqual(planProductsMessage(view({}, 'inactive')), { kind: 'no-plan', published: 60 });
  assert.equal(planProductsMessage(view({ published: 0 }, 'inactive')), null);
  assert.equal(planProductState(view({}, 'inactive'), gid('1')), 'not-for-sale');
  for (const unknown of [null, { status: 'unavailable' as const }, { status: 'inactive' as const }]) {
    assert.equal(planProductsMessage(unknown), null);
    assert.equal(planProductState(unknown, gid('1')), null);
  }
});

test('each product says whether customers can buy it now and from the start of a smaller plan', () => {
  const coming = view({ next: { ...plan(), startsAt } });
  assert.equal(planProductState(coming, gid('1')), 'stays');
  assert.deepEqual(planProductState(coming, gid('4')), { until: startsAt });
  const current = view({ current: plan() });
  assert.equal(planProductState(current, gid('1')), null, 'nothing changes for it');
  assert.equal(planProductState(current, gid('4')), 'not-for-sale');
  // Left out now already: a date would promise too much.
  const both = view({ current: plan(), next: { ...plan({ places: 1, productIds: ['1'] }), startsAt } });
  assert.equal(planProductState(both, gid('4')), 'not-for-sale');
  assert.deepEqual(planProductState(both, gid('2')), { until: startsAt });
  assert.equal(planProductState(view(), gid('4')), null, 'no plan has a limit');
});

test('the start day is the store’s own day, in the merchant’s language', () => {
  const late = '2027-01-14T23:30:00.000Z';
  const on = (timeZone: string | null, locale: string) =>
    planStartDay(late, { ...view(), ...(timeZone && { timeZone }) }, locale);
  assert.equal(on('Europe/Amsterdam', 'nl'), '15 januari');
  assert.equal(on('America/New_York', 'en-GB'), '14 January');
  assert.equal(on(null, 'de'), '14. Januar');
});
