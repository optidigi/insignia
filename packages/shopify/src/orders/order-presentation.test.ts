import { expect, test } from 'vitest';
import { graphqlRequest, required } from '../../test/fixture-assertions.js';
import { readOrderPresentation } from './order-presentation.js';

const target = {
  orderId: 'gid://shopify/Order/1',
  lines: [
    {
      orderLineId: 'gid://shopify/LineItem/2',
    },
  ],
};
const order = {
  id: target.orderId,
  name: '#1001',
  lineItems: {
    nodes: [
      {
        id: required(target.lines[0]).orderLineId,
        title: 'Purchased shirt',
        variantTitle: 'Blue / L',
      },
    ],
    pageInfo: { hasNextPage: false },
  },
};
test('retained order labels bind to exact order and purchased line identities', async () => {
  const transport = { read: async () => ({ order }) };
  expect(await readOrderPresentation(transport, target)).toEqual({
    orderName: '#1001',
    lines: [{ orderLineId: required(target.lines[0]).orderLineId, title: 'Purchased shirt', variantTitle: 'Blue / L' }],
  });
  await expect(
    readOrderPresentation({ read: async () => ({ order: { ...order, id: 'gid://shopify/Order/9' } }) }, target),
  ).rejects.toThrow();
  const foreign = structuredClone(order);
  required(foreign.lineItems.nodes[0]).id = 'gid://shopify/LineItem/9';
  expect((await readOrderPresentation({ read: async () => ({ order: foreign }) }, target))?.lines).toEqual([]);
});

test('a single-variant (Default Title) line keeps its product title without a variant title', async () => {
  // Shopify reports no variantTitle for a product's only "Default Title" variant.
  const single = {
    ...order,
    lineItems: { ...order.lineItems, nodes: [{ ...order.lineItems.nodes[0], variantTitle: null }] },
  };
  expect((await readOrderPresentation({ read: async () => ({ order: single }) }, target))?.lines).toEqual([
    { orderLineId: 'gid://shopify/LineItem/2', title: 'Purchased shirt', variantTitle: null },
  ]);
});

test('presentation transport uses pinned read-only query and rejects revoked authorization', async () => {
  const { createOrderPresentationTransport } = await import('./order-presentation.js');
  let request: RequestInit | undefined;
  const transport = createOrderPresentationTransport({
    shop: 'fixture.myshopify.com',
    accessToken: 'synthetic',
    fetchImpl: async (url, init) => {
      expect(url).toBe('https://fixture.myshopify.com/admin/api/2026-10/graphql.json');
      request = init;
      return new Response(JSON.stringify({ data: { order } }));
    },
  });
  expect((await readOrderPresentation(transport, target))?.orderName).toBe('#1001');
  const { query } = graphqlRequest(String(request?.body));
  expect(query).not.toMatch(/mutation|customer|email|shippingAddress/);
  // Staff with order access only may not read products; asking for them could cost every name.
  expect(query).not.toMatch(/product|variant \{/);
  const denied = createOrderPresentationTransport({
    shop: 'fixture.myshopify.com',
    accessToken: 'synthetic',
    fetchImpl: async () => new Response('', { status: 403 }),
  });
  await expect(readOrderPresentation(denied, target)).rejects.toThrow();
  // A revoked online grant is a typed 401, so the admin route can recover the read.
  const revoked = createOrderPresentationTransport({
    shop: 'fixture.myshopify.com',
    accessToken: 'synthetic',
    fetchImpl: async () => new Response('', { status: 401 }),
  });
  await expect(revoked.read({ ids: ['gid://shopify/Order/1'] })).rejects.toMatchObject({
    name: 'OrderPresentationReadError',
    status: 401,
    message: 'Order presentation read failed',
  });
});
