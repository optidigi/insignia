import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepStorePlan } from '../src/server/store-plan.ts';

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
        active,
        observedAt: '2026-12-28T12:00:00.000Z',
        items: handles.map((handle) => ({ handle })) as unknown as Parameters<typeof keepStorePlan>[3]['items'],
      },
    );
  await keep(true, 'insignia-free');
  await keep(true, 'another-plan');
  await keep(true, 'insignia-free', 'insignia-pro');
  await keep(false);
  assert.deepEqual(
    seen,
    ['free', 'none'].map((plan) => ['shop', plan, '2026-12-28T12:00:00.000Z']),
  );
  assert.deepEqual(tracked, []);
  before = 'free';
  await keep(true, 'insignia-pro');
  assert.deepEqual(tracked, [[{ shopId: 'shop' }, 'plan_changed', { from: 'free', to: 'pro' }]]);
});

test('a database that fails never fails the answer', async () => {
  await keepStorePlan({ storePlans: { see: () => Promise.reject(new Error('down')) } }, undefined, 'shop', {
    active: false,
    items: [],
    observedAt: '2026-12-28T12:00:00.000Z',
  });
});
