import assert from 'node:assert/strict';
import { test } from 'node:test';
import { designerDay } from '@insignia/contracts';
import { createDesignerDays } from '../dist/designer-days.js';

test('each finished day is sent once for its store, with a time inside that day', async () => {
  const first: Record<string, number> = { opened: 3, left_review: 1, added_to_cart: 1 };
  const second: Record<string, number> = { opened: 1 };
  const days = [
    { shopId: 'shop-a', day: '2026-12-26', counts: first },
    { shopId: 'shop-b', day: '2026-12-27', counts: second },
  ];
  const sent: unknown[] = [];
  const worker = () =>
    createDesignerDays({
      store: { takeDesignerDay: async () => days.shift() ?? null },
      track: (...event) => void sent.push(event),
    });
  await Promise.all([worker().runOnce(), worker().runOnce()]);
  await worker().runOnce();
  const event = (shopId: string, day: string, counts: Record<string, number>) => [
    { shopId },
    'designer_day_counted',
    designerDay(counts),
    { once: day, at: new Date(`${day}T12:00:00Z`) },
  ];
  assert.deepEqual(sent, [event('shop-a', '2026-12-26', first), event('shop-b', '2026-12-27', second)]);
});
