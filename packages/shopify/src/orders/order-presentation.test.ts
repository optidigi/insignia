import { expect, test } from 'vitest';
import { graphqlRequest, required } from '../../test/fixture-assertions.js';
import { readOrderCustomized, readOrderPresentation } from './order-presentation.js';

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
  edited: false,
  agreements: {
    nodes: [{ __typename: 'OrderAgreement', happenedAt: '2026-10-20T10:00:00Z' }],
    pageInfo: { hasNextPage: false },
  },
  lineItems: {
    nodes: [
      {
        id: required(target.lines[0]).orderLineId,
        title: 'Purchased shirt',
        variantTitle: 'Blue / L',
        quantity: 10,
        currentQuantity: 10,
      },
    ],
    pageInfo: { hasNextPage: false },
  },
};
test('retained order labels bind to exact order and purchased line identities', async () => {
  const transport = { read: async () => ({ order }) };
  expect(await readOrderPresentation(transport, target)).toEqual({
    orderName: '#1001',
    edited: false,
    editedAt: null,
    lines: [
      {
        orderLineId: required(target.lines[0]).orderLineId,
        title: 'Purchased shirt',
        variantTitle: 'Blue / L',
        currentQuantity: 10,
      },
    ],
  });
  await expect(
    readOrderPresentation({ read: async () => ({ order: { ...order, id: 'gid://shopify/Order/9' } }) }, target),
  ).rejects.toThrow();
  const foreign = structuredClone(order);
  required(foreign.lineItems.nodes[0]).id = 'gid://shopify/LineItem/9';
  expect((await readOrderPresentation({ read: async () => ({ order: foreign }) }, target))?.lines).toEqual([]);
});

test('an order that was not edited gives what Shopify charged, or nothing when an amount is missing', async () => {
  const money = (amount: string, currencyCode = 'EUR') => ({ presentmentMoney: { amount, currencyCode } });
  const placed = {
    ...order,
    taxesIncluded: false,
    totalDiscountsSet: money('10.0'),
    totalShippingPriceSet: money('5.95'),
    totalTaxSet: money('18.06'),
    lineItems: {
      ...order.lineItems,
      nodes: [
        { ...required(order.lineItems.nodes[0]), currentQuantity: 4, originalUnitPriceSet: money('9.0') },
        { id: 'gid://shopify/LineItem/3', quantity: 1, currentQuantity: 1, originalUnitPriceSet: money('2.5') },
      ],
    },
  };
  const read = async (changed: object) =>
    (await readOrderPresentation({ read: async () => ({ order: { ...placed, ...changed } }) }, target))?.charged;
  const charged = {
    currency: 'EUR',
    lines: [
      { unitPrice: '9.0', quantity: 10 },
      { unitPrice: '2.5', quantity: 1 },
    ],
    discount: '10.0',
    shipping: '5.95',
    tax: '18.06',
  };
  expect(await read({})).toEqual(charged);
  expect(await read({ taxesIncluded: true })).toEqual({ ...charged, tax: null });
  for (const changed of [
    { edited: true },
    { totalDiscountsSet: null },
    { totalTaxSet: money('18.06', 'USD') },
    { lineItems: { ...placed.lineItems, pageInfo: { hasNextPage: true } } },
    { lineItems: order.lineItems },
  ])
    expect(await read(changed)).toBeUndefined();
});

test('a single-variant (Default Title) line keeps its product title without a variant title', async () => {
  // Shopify reports no variantTitle for a product's only "Default Title" variant.
  const single = {
    ...order,
    lineItems: { ...order.lineItems, nodes: [{ ...order.lineItems.nodes[0], variantTitle: null }] },
  };
  expect((await readOrderPresentation({ read: async () => ({ order: single }) }, target))?.lines).toEqual([
    { orderLineId: 'gid://shopify/LineItem/2', title: 'Purchased shirt', variantTitle: null, currentQuantity: 10 },
  ]);
});

test('an edited order gives its current counts and the date of its newest edit, which a refund does not move', async () => {
  const read = async (change: Record<string, unknown>, line: Record<string, unknown> = {}) => {
    const lineItems = { ...order.lineItems, nodes: [{ ...order.lineItems.nodes[0], ...line }] };
    const result = await readOrderPresentation(
      { read: async () => ({ order: { ...order, edited: true, lineItems, ...change } }) },
      target,
    );
    return [result?.edited, result?.editedAt, result?.lines[0]?.currentQuantity];
  };
  const agreement = (type: string, happenedAt: string) => ({ __typename: type, happenedAt });
  const agreements = (nodes: unknown[], hasNextPage = false) => ({ agreements: { nodes, pageInfo: { hasNextPage } } });
  const edits = [
    agreement('OrderAgreement', '2026-10-20T10:00:00Z'),
    agreement('OrderEditAgreement', '2026-10-22T10:00:00Z'),
    agreement('OrderEditAgreement', '2026-10-21T10:00:00Z'),
    agreement('RefundAgreement', '2026-10-25T10:00:00Z'),
  ];
  const at = '2026-10-22T10:00:00.000Z';
  expect(await read(agreements(edits), { currentQuantity: 6 })).toEqual([true, at, 6]);
  expect(await read(agreements(edits), { currentQuantity: 0 })).toEqual([true, at, 0]);
  // No certain date: a longer list, no edit in it, or an unreadable time.
  expect((await read(agreements(edits, true)))[1]).toBeNull();
  expect((await read(agreements(edits.slice(0, 1))))[1]).toBeNull();
  expect((await read(agreements([agreement('OrderEditAgreement', 'soon')])))[1]).toBeNull();
  // Never a count above what Shopify says was ordered, and none made up.
  expect((await read(agreements(edits), { currentQuantity: 11 }))[2]).toBeNull();
  expect((await read(agreements(edits), { currentQuantity: undefined }))[2]).toBeNull();
  expect((await read({ ...agreements(edits), edited: undefined }))[0]).toBe(true);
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
  await transport.read({ id: target.orderId }, 'query Other { shop { id } }');
  expect(graphqlRequest(String(request?.body)).query).toBe('query Other { shop { id } }');
});

test('the order note is read only when asked for, keeps its line breaks and never costs the rest of the order', async () => {
  const { createOrderPresentationTransport } = await import('./order-presentation.js');
  const sent: unknown[] = [];
  const read = (body: unknown, note = true) =>
    readOrderPresentation(
      createOrderPresentationTransport({
        shop: 'fixture.myshopify.com',
        accessToken: 'synthetic',
        fetchImpl: async (_url, init) => {
          sent.push(graphqlRequest(String(init?.body)).variables.note);
          return new Response(JSON.stringify(body));
        },
      }),
      { ...target, ...(note && { note }) },
    );
  const answer = (note: unknown) => ({ data: { order: { ...order, note } } });
  expect((await read(answer('Friday\n<b>please</b>')))?.note).toBe('Friday\n<b>please</b>');
  expect((await read(answer(null)))?.note).toBe('');
  expect((await read(answer('')))?.note).toBe('');
  expect((await read(answer('a'.repeat(6000))))?.note).toHaveLength(5000);
  // Not read: another kind of value, no value, or a refusal of this one field.
  expect((await read(answer(7)))?.note).toBeNull();
  expect((await read({ data: { order } }))?.note).toBeNull();
  const refused = (path: string[]) => ({ ...answer(null), errors: [{ message: 'Access denied', path }] });
  expect(await read(refused(['order', 'note']))).toMatchObject({
    orderName: '#1001',
    note: null,
    lines: [{ currentQuantity: 10 }],
  });
  await expect(read(refused(['order', 'name']))).rejects.toThrow('Order presentation GraphQL response invalid');
  expect(sent.splice(0)).toEqual(Array(8).fill(true));
  expect(await read({ data: { order } }, false)).not.toHaveProperty('note');
  expect(sent).toEqual([false]);
});

test('knows an order with a customized line, also inside a bundle, from one without, and one Shopify doesn’t return', async () => {
  const id = 'gid://shopify/Order/1';
  const line = (own: string[], group: string[] | null = null) => ({
    customAttributes: own.map((key) => ({ key })),
    lineItemGroup: group && { customAttributes: group.map((key) => ({ key })) },
  });
  const queries: (string | undefined)[] = [];
  const read = (nodes: unknown[], hasNextPage = false) =>
    readOrderCustomized(
      {
        read: async (_, query) => {
          queries.push(query);
          return { order: { id, lineItems: { nodes, pageInfo: { hasNextPage } } } };
        },
      },
      id,
    );
  expect(await read([line(['Engraving']), line(['_insignia_ref_v3'])])).toBe(true);
  expect(await read([line([], ['_insignia_ref_v3'])])).toBe(true);
  expect(await read([line(['Engraving']), line([], ['Gift'])])).toBe(false);
  expect(await read([line(['_insignia_ref_v3'])], true)).toBe(true);
  // More lines than one read gives: "none" would be a guess.
  await expect(read([line(['Engraving'])], true)).rejects.toThrow('Order lines incomplete');
  expect(queries[0]).not.toMatch(/mutation|customer|email|shippingAddress|note|product/);
  expect(await readOrderCustomized({ read: async () => ({ order: null }) }, id)).toBeNull();
  await expect(
    readOrderCustomized(
      { read: async () => ({ order: { id: 'gid://shopify/Order/9', lineItems: { nodes: [] } } }) },
      id,
    ),
  ).rejects.toThrow('Invalid order identity');
});
