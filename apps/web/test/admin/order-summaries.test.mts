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
