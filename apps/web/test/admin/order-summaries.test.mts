import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrderFulfillmentStatusSchema } from '@insignia/contracts';
import type { AdminActor } from '../../src/server/admin/contracts.ts';
import { createOrderPresentation } from '../../src/server/admin/order-presentation.ts';

const gid = (n: number) => `gid://shopify/Order/${n}`;
const actor = { shop: 'fixture.myshopify.com', canReadOrders: true, expiresAtMs: Date.now() + 60_000 } as AdminActor;
const { orderSummaries } = createOrderPresentation({
  active: async () => ({}) as never,
  grant: () => ({ accessToken: 'synthetic' }) as never,
});

test('the same call gives the total after order edits; one that cannot be read is left out', async (t) => {
  const money = (amount: unknown, currencyCode: unknown) => ({ presentmentMoney: { amount, currencyCode } });
  const totals: unknown[] = [
    money('2110.0', 'EUR'),
    money('1500.0', 'JPY'),
    money('0.0', 'EUR'),
    money('10.005', 'EUR'),
    money('-1.0', 'EUR'),
    money('1.0', 'XXX'),
    { presentmentMoney: null },
    null,
    undefined,
  ];
  let query = '';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    query = String(init?.body);
    return Response.json({
      data: { nodes: totals.map((currentTotalPriceSet, n) => ({ id: gid(n + 1), name: null, currentTotalPriceSet })) },
    });
  });
  const summaries = await orderSummaries(
    actor,
    totals.map((_, n) => gid(n + 1)),
  );
  assert.match(query, /currentTotalPriceSet \{ presentmentMoney/);
  assert.deepEqual(
    totals.map((_, n) => summaries[gid(n + 1)]?.currentTotal),
    [
      { minor: '211000', currency: 'EUR' },
      { minor: '1500', currency: 'JPY' },
      { minor: '0', currency: 'EUR' },
      ...Array(6).fill(undefined),
    ],
  );
});

test('one Shopify call gives the names and shipping statuses; an unknown status is left out (#1306)', async (t) => {
  // Every status of Shopify's OrderDisplayFulfillmentStatus (Admin API 2026-10), then answers this version can't show.
  const known = OrderFulfillmentStatusSchema.options;
  assert.equal(known.length, 11);
  const statuses: unknown[] = [...known, 'SOMETHING_NEW', null, undefined, 7];
  const queries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    queries.push(String(init?.body));
    return Response.json({
      data: {
        nodes: statuses.map((displayFulfillmentStatus, n) => ({
          id: gid(n + 1),
          name: `#${n + 1}`,
          displayFulfillmentStatus,
        })),
      },
    });
  });
  const summaries = await orderSummaries(
    actor,
    statuses.map((_, n) => gid(n + 1)),
  );
  assert.equal(queries.length, 1);
  assert.match(String(queries[0]), /displayFulfillmentStatus/);
  assert.deepEqual(
    summaries,
    Object.fromEntries(
      statuses.map((status, n) => [
        gid(n + 1),
        { name: `#${n + 1}`, ...(n < known.length && { fulfillmentStatus: status }) },
      ]),
    ),
  );
});
