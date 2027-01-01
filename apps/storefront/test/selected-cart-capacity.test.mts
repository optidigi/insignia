import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUYER_CART_CAPACITY, type BuyerCartCapacity } from '@insignia/contracts';
import type { CartRequest } from '../../../frontend/designer/src/runtime.ts';
import type { DesiredGroup } from '../src/buyer.ts';
import { shirtConfig } from './buyer-configs.mts';
import { createLiveDesignerPorts, designerAlias } from './live-ports.mts';
import { lineCarriers, requestUrl } from './support.mts';

const size = (id: string, value: string) => ({
  id,
  label: value,
  available: true,
  selectedOptions: [{ name: 'Size', value }],
  baseUnitMinor: '1000',
});
const source = {
  ...shirtConfig,
  variants: [
    size('101', 'S'),
    size('102', 'M'),
    // The sizes the cart already holds; a size no longer sold would leave the cart instead of counting.
    ...Array.from({ length: 63 }, (_, index) => size(String(900 + index), `Cart ${index}`)),
  ],
};
/** A design already in the cart, as the server rebuilds it from the observed signed lines. */
const retained = (entries: number, quantity = 1): DesiredGroup => ({
  productId: '111',
  configRevisionId: source.revisionId,
  revisionContentHash: source.contentHash,
  design: {
    placements: [
      { placementId: 'front', methodId: 'print', stepId: 'small', artwork: { kind: 'deferred', intentId: 'other' } },
    ],
    options: [],
  },
  variants: Array.from({ length: entries }, (_, index) => ({ variantId: String(900 + index), quantity })),
});

function fixture(
  cartGroups: DesiredGroup[],
  options: {
    customized?: number;
    ordinary?: number;
    proposalError?: unknown;
    company?: boolean;
    cartCapacity?: BuyerCartCapacity;
  } = {},
) {
  const routes: string[] = [];
  const proposals: Record<string, unknown>[] = [];
  const values = new Map<string, string>();
  const carrier = lineCarriers([{ variantId: '900', unitMinor: '1500' }]).carriers[0] ?? '';
  const items = Array.from({ length: options.customized ?? (cartGroups.length ? 1 : 0) }, (_, index) => ({
    key: `line-${index}`,
    variant_id: 900,
    quantity: 1,
    properties: { _insignia_line_v3: carrier },
  }));
  for (let index = 0; index < (options.ordinary ?? 0); index++)
    items.push({ key: `ordinary-${index}`, variant_id: 5000 + index, quantity: 1, properties: {} } as never);
  const config = { ...source, ...(options.cartCapacity && { cartCapacity: options.cartCapacity }) };
  const live = createLiveDesignerPorts({
    source: config,
    productId: '111',
    proxyBase: '/apps/insignia',
    cartRoot: '/',
    country: 'US',
    marketId: '42',
    ...(options.company && { companyLocationId: '77' }),
    locale: 'en',
    storeName: 'Store',
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) },
    fetchImpl: async (url, init = {}) => {
      const path = new URL(requestUrl(url), 'https://fixture.test').pathname;
      routes.push(path.split('/').at(-1) ?? path);
      if (path.endsWith('/sessions'))
        return Response.json({
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
      if (path.endsWith('/config')) return Response.json({ ...config, handle: 'shirt' });
      if (path === '/products/shirt.js')
        return Response.json({ variants: source.variants.map(({ id }) => ({ id: Number(id), price: 900 })) });
      if (path.endsWith('/cart-state')) return Response.json({ groups: cartGroups, repairRequired: false });
      if (/\/designs\/[^/]+$/.test(path))
        return Response.json({ id: path.split('/').at(-1), version: 1, value: JSON.parse(String(init.body)).group });
      if (path.endsWith('/quote-proposals')) proposals.push(JSON.parse(String(init.body)));
      if (path.endsWith('/quote-proposals') && options.proposalError)
        return Response.json(options.proposalError, { status: 422 });
      if (path.endsWith('/quote-proposals'))
        return Response.json({
          proposalId: '11111111-1111-4111-8111-000000000001',
          hash: 'b'.repeat(64),
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          currency: 'USD',
          exponent: 2,
          customizedQuantity: 1,
          totalMinor: '1500',
          groups: [
            {
              productId: '111',
              quantity: 1,
              setupMinor: '0',
              customizationUnitMinor: '500',
              baseTotalMinor: '1000',
              totalMinor: '1500',
            },
          ],
          changedGroups: [],
        });
      return Response.json({ items, attributes: {}, currency: 'USD' });
    },
  });
  return { live, routes, proposals };
}
const request = (variants: { variantId: string; quantity: number }[]): CartRequest => ({
  requestId: 'request',
  idempotencyKey: crypto.randomUUID(),
  operation: 'added',
  artworks: [],
  signal: new AbortController().signal,
  design: {
    id: crypto.randomUUID(),
    options: [],
    prints: [{ id: designerAlias('front'), artworkId: 'later', size: 0, method: designerAlias('print') }],
    quantities: {},
    variants,
  },
});

for (const [name, cart, variants] of [
  [
    'one design with two sizes of 6,000 garments',
    [],
    [
      { variantId: '101', quantity: 6000 },
      { variantId: '102', quantity: 6000 },
    ],
  ],
  [
    '31 retained variant entries plus two new sizes',
    [retained(31)],
    [
      { variantId: '101', quantity: 1 },
      { variantId: '102', quantity: 1 },
    ],
  ],
  ['9,999 retained garments plus two more', [retained(1, 9999)], [{ variantId: '101', quantity: 2 }]],
] as const) {
  test(`the Designer reports the cart limit instead of proposing: ${name} (#335)`, async () => {
    const app = fixture([...cart]);
    await assert.rejects(app.live.ports.review!.prepare(request([...variants])), { code: 'CAPACITY_EXCEEDED' });
    assert.equal(app.routes.includes('quote-proposals'), false, 'an over-capacity cart is never sent');
  });
}

test('a cart at exactly 32 variant entries and 10,000 garments is still proposed (#335)', async () => {
  const app = fixture([retained(30, 333)]);
  await app.live.ports.review!.prepare(
    request([
      { variantId: '101', quantity: 5 },
      { variantId: '102', quantity: 5 },
    ]),
  );
  assert.equal(app.routes.includes('quote-proposals'), true);
});

test('the limits that the configuration names decide', async () => {
  const cartCapacity = BUYER_CART_CAPACITY;
  const chosen = (variantId: string, quantity: number) => ({ variantId, quantity });
  const full = fixture([retained(62, 500_000)], { cartCapacity });
  await full.live.ports.review!.prepare(request([chosen('101', 500_000), chosen('102', 500_000)]));
  assert.equal(full.routes.includes('quote-proposals'), true);
  for (const [cart, variants] of [
    [[retained(63)], [chosen('101', 1), chosen('102', 1)]],
    [[], [chosen('101', 500_001)]],
  ] as const) {
    const over = fixture([...cart], { cartCapacity });
    await assert.rejects(over.live.ports.review!.prepare(request([...variants])), { code: 'CAPACITY_EXCEEDED' });
    assert.equal(over.routes.includes('quote-proposals'), false);
  }
});

test('more than 64 customized lines in the cart, such as an old and a new set, get no quote', async () => {
  for (const [customized, asked] of [
    [64, true],
    [65, false],
  ] as const) {
    const app = fixture([retained(63)], { customized, cartCapacity: BUYER_CART_CAPACITY });
    const prepared = app.live.ports.review!.prepare(request([{ variantId: '101', quantity: 1 }]));
    await (asked ? prepared : assert.rejects(prepared, { code: 'CAPACITY_EXCEEDED' }));
    assert.equal(app.routes.includes('quote-proposals'), asked);
  }
});

test('more than 200 cart lines in total is reported as its own cart limit, before or from the server (#335)', async () => {
  const app = fixture([], { ordinary: 199 });
  await assert.rejects(
    app.live.ports.review!.prepare(
      request([
        { variantId: '101', quantity: 1 },
        { variantId: '102', quantity: 1 },
      ]),
    ),
    { code: 'CAPACITY_EXCEEDED', cartLines: true },
  );
  assert.equal(app.routes.includes('quote-proposals'), false);
  const server = fixture([], {
    proposalError: {
      code: 'CAPACITY_EXCEEDED',
      message: 'Your cart has too many items to customize.',
      requestId: 'r',
      details: { reason: 'CART_LINES' },
    },
  });
  await assert.rejects(server.live.ports.review!.prepare(request([{ variantId: '101', quantity: 1 }])), {
    status: 422,
    code: 'CAPACITY_EXCEEDED',
    cartLines: true,
  });
});

test('a proposal names the company location and the garment prices the page showed for it', async () => {
  const shopper = fixture([]);
  await shopper.live.ports.review!.prepare(request([{ variantId: '101', quantity: 1 }]));
  assert.equal('company' in (shopper.proposals[0] ?? {}), false);
  const company = fixture([], { company: true });
  await company.live.ports.review!.prepare(request([{ variantId: '101', quantity: 1 }]));
  assert.deepEqual(company.proposals[0]?.company, { locationId: '77', prices: { '101': '1000' } });
});

test('the lines of other designs are what the limit counts besides the open design', async () => {
  const { live } = fixture([retained(1)], { ordinary: 3 });
  const { signal } = new AbortController();
  assert.equal(await live.ports.cart.otherLines!({ requestId: '', signal }), 1);
  live.registerDesign('open', retained(1));
  assert.equal(await live.ports.cart.otherLines!({ requestId: 'open', signal }), 0);
});
