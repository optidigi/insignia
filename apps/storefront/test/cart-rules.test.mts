import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesignerQuoteReview } from '../../../frontend/designer/src/quote-review.ts';
import type { CartReceipt, CartRequest } from '../../../frontend/designer/src/runtime.ts';
import type { BuyerConfig, DesiredGroup } from '../src/buyer.ts';
import type { RepairState } from '../src/designer/repair-state.ts';
import { shirtConfig } from './buyer-configs.mts';
import { createLiveDesignerPorts, designerAlias } from './live-ports.mts';
import { type AjaxItem, fetchBody, lineCarriers, requestUrl, v3Carrier } from './support.mts';

/**
 * #1301: what Add to cart does with the customized items already in the cart. Checkout accepts one signed set per cart,
 * so an item that can't join it leaves; the cart page tells the shopper afterwards.
 */
type State = 'keep' | 'named' | 'gone';
type InCart = { product: string; quantity: number; state?: State };

const product = (id: string, change: Partial<BuyerConfig> = {}): BuyerConfig => ({
  ...shirtConfig,
  productId: id,
  title: `Product ${id}`,
  variants: shirtConfig.variants.map((variant) => ({ ...variant, id: `${id}1` })),
  ...change,
});
const groupOf = ({ product: id, quantity }: InCart): DesiredGroup => ({
  productId: id,
  configRevisionId: 'earlier',
  revisionContentHash: 'e'.repeat(64),
  design: {
    placements: [
      { placementId: 'front', methodId: 'print', stepId: 'small', artwork: { kind: 'deferred', intentId: id } },
    ],
    options: [],
  },
  variants: [{ variantId: `${id}1`, quantity }],
});
/** Lines of one signed set. */
function signed(variants: DesiredGroup['variants'], set: number) {
  const { carriers } = lineCarriers(
    variants.map(({ variantId }) => ({ variantId, unitMinor: '1500' })),
    { set },
  );
  return variants.map((variant, index) => ({
    ...variant,
    properties: { _insignia_line_v3: carriers[index] ?? '' },
  }));
}
/** The product open in the Designer. */
const OWN = '111';

function shop(
  inCart: InCart[],
  options: {
    /** Answers a product's config read; by default it is for sale as it was. */
    config?: (id: string) => BuyerConfig | Response;
    /** Answers the cart-state read instead of `inCart`. */
    cartState?: () => Response | undefined;
    /** The Designer edits the cart's item of product 111. */
    editing?: boolean;
    lifetime?: () => number;
    /** Shopify's answer to every cart write. */
    refusal?: number;
  } = {},
) {
  const values = new Map<string, string>();
  let lines = inCart.map((item, index) => ({ ...item, key: `custom-${index}` }));
  let items: AjaxItem[] = [
    { key: 'ordinary', variant_id: 7, quantity: 2, properties: { note: 'gift' } },
    ...lines.map(({ key, product: id, quantity }, index) => ({
      key,
      variant_id: Number(`${id}1`),
      quantity,
      product_title: `Product ${id}`,
      properties: { _insignia_line_v3: v3Carrier(`${id}1`, index + 2) },
    })),
  ];
  const asked: string[] = [];
  const proposed: DesiredGroup[][] = [];
  const reviews: DesignerQuoteReview[] = [];
  const repairs: RepairState[] = [];
  const followed: number[] = [];
  const writes: string[] = [];
  const source = product(OWN);
  const live = createLiveDesignerPorts({
    source,
    productId: OWN,
    proxyBase: '/apps/insignia',
    cartRoot: '/',
    country: 'US',
    marketId: '42',
    locale: 'en',
    storeName: 'Store',
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) },
    onReview: (review) => void reviews.push(review),
    onNeedsReview: (state) => void repairs.push(state),
    onCartLine: ({ groups }) =>
      void followed.push(groups.find(({ productId }) => productId === OWN)?.variants[0]?.quantity ?? 0),
    fetchImpl: async (url, init = {}) => {
      const { pathname: path, search, searchParams } = new URL(requestUrl(url), 'https://fixture.test');
      if (path.endsWith('/sessions'))
        return Response.json({
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
      if (path.endsWith('/config')) {
        const answer = options.config?.(searchParams.get('productId') ?? '') ?? product(searchParams.get('productId')!);
        return answer instanceof Response ? answer.clone() : Response.json(answer);
      }
      if (path.endsWith('/cart-state')) {
        asked.push(search);
        const answer = options.cartState?.();
        if (answer) return answer;
        const sent: { key: string }[] = JSON.parse(String(init.body)).lines;
        const present = lines.filter(({ key }) => sent.some((line) => line.key === key));
        const kept = present.filter(({ state = 'keep' }) => state === 'keep');
        return Response.json({
          groups: kept.map(groupOf),
          labels: {},
          renewable: false,
          items: present.map(({ key, state = 'keep' }) => ({
            key,
            state,
            ...(state === 'keep' ? { group: kept.findIndex((line) => line.key === key) } : {}),
          })),
        });
      }
      if (/\/designs\/[^/]+$/.test(path))
        return Response.json({ id: path.split('/').at(-1), version: 1, value: JSON.parse(String(init.body)).group });
      if (path.endsWith('/quote-proposals')) {
        const groups: DesiredGroup[] = JSON.parse(String(init.body)).groups;
        proposed.push(groups);
        return Response.json({
          proposalId: `11111111-1111-4111-8111-${String(proposed.length).padStart(12, '0')}`,
          // The hash covers the priced groups, never what isn't in them.
          hash: 'b'.repeat(64),
          expiresAt: new Date(Date.now() + (options.lifetime?.() ?? 300_000)).toISOString(),
          currency: 'USD',
          exponent: 2,
          customizedQuantity: 1,
          totalMinor: '1500',
          groups: groups.map((selection) => ({
            productId: selection.productId,
            selection,
            quantity: 1,
            setupMinor: '0',
            customizationUnitMinor: '500',
            baseTotalMinor: '1000',
            totalMinor: '1500',
          })),
          changedGroups: [],
        });
      }
      if (path.endsWith('/accept')) {
        const desired = proposed.at(-1) ?? [];
        return Response.json({
          quoteId: '33333333-3333-4333-8333-333333333333',
          setId: '44444444-4444-4444-8444-444444444444',
          validThroughDay: 30000,
          applicationId: '22222222-2222-4222-8222-222222222222',
          buckets: signed(
            desired.flatMap(({ variants }) => variants),
            100 + proposed.length,
          ),
          desired,
        });
      }
      if (path.endsWith('/confirm'))
        return Response.json({ id: '22222222-2222-4222-8222-222222222222', status: 'APPLIED' });
      if (init.method === 'POST') {
        const body = fetchBody(init);
        writes.push(path);
        if (options.refusal) return Response.json({ description: 'Sold out' }, { status: options.refusal });
        if (body.updates) items = items.filter(({ key }) => body.updates?.[key] !== 0);
        for (const item of body.items ?? [])
          items.push({
            key: `new-${items.length}`,
            variant_id: item.id,
            quantity: item.quantity,
            properties: item.properties,
          });
      }
      return Response.json({ items, attributes: {}, currency: 'USD' });
    },
  });
  const request: CartRequest = {
    requestId: 'request',
    idempotencyKey: 'attempt-key',
    operation: options.editing ? 'updated' : 'added',
    artworks: [],
    signal: new AbortController().signal,
    design: {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      options: [],
      prints: [{ id: designerAlias('front'), artworkId: 'later', size: 0, method: designerAlias('print') }],
      quantities: {},
      variants: [{ variantId: `${OWN}1`, quantity: 1 }],
    },
  };
  const own = inCart.find((item) => item.product === OWN);
  if (options.editing && own) live.registerDesign(request.design.id, groupOf(own));
  return {
    live,
    request,
    asked,
    proposed,
    reviews,
    repairs,
    followed,
    writes,
    /** What the cart page will say left the cart: how many items, and a single one's name. */
    removed: () => JSON.parse(values.get('insignia-cart-removed-v1') ?? 'null') as unknown,
    review: () => live.ports.review!.prepare(request),
    add: () => withWindow(() => live.ports.cart.commit(request)) as Promise<CartReceipt>,
    /** Each customized cart line as its variant and quantity. */
    customized: () =>
      items
        .filter(({ properties }) => properties._insignia_line_v3)
        .map(({ variant_id, quantity }) => `${variant_id}×${quantity}`),
    ordinary: () => items.filter(({ properties }) => !properties._insignia_line_v3),
    change(next: InCart[]) {
      lines = next.map((item, index) => ({ ...item, key: `custom-${index}` }));
    },
    /** The theme changes or removes a cart line. */
    native(index: number, quantity: number) {
      const key = `custom-${index}`;
      items = items.flatMap((item) => (item.key !== key ? [item] : quantity ? [{ ...item, quantity }] : []));
      lines = lines.flatMap((line) => (line.key !== key ? [line] : quantity ? [{ ...line, quantity }] : []));
    },
  };
}
async function withWindow<T>(run: () => Promise<T>): Promise<T> {
  const previous = Reflect.get(globalThis, 'window');
  Reflect.set(globalThis, 'window', new EventTarget());
  try {
    return await run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'window');
    else Reflect.set(globalThis, 'window', previous);
  }
}
const ORDINARY: AjaxItem[] = [{ key: 'ordinary', variant_id: 7, quantity: 2, properties: { note: 'gift' } }];

test('items that can’t be ordered anymore leave with Add to cart, which writes down how many', async () => {
  const app = shop([
    { product: '222', quantity: 3, state: 'gone' },
    { product: '333', quantity: 1, state: 'gone' },
  ]);
  await app.review();
  assert.equal(app.removed(), null, 'nothing has left yet');
  assert.deepEqual(
    app.proposed[0]?.map(({ productId }) => productId),
    [OWN],
  );
  assert.deepEqual(app.writes, [], 'nothing leaves before the press');
  assert.equal((await app.add()).kind, 'applied');
  assert.deepEqual(app.customized(), ['1111×1']);
  assert.deepEqual(app.removed(), [4, null]);
  assert.deepEqual(app.ordinary(), ORDINARY);
  assert.deepEqual(app.repairs, []);
  assert.deepEqual([...new Set(app.asked)], ['?items=1'], 'the answer per item is asked for');
});

for (const [name, cart, removed] of [
  ['one', [{ product: '222', quantity: 1, state: 'named' }], [1, 'Product 222']],
  ['one that can’t be ordered', [{ product: '222', quantity: 1, state: 'gone' }], [1, 'Product 222']],
  [
    'several, counted as the cart does',
    [
      { product: '222', quantity: 3, state: 'named' },
      { product: '333', quantity: 2, state: 'named' },
      { product: '444', quantity: 9, state: 'gone' },
    ],
    [14, null],
  ],
] as [string, InCart[], unknown][])
  test(`items that can’t stay are written down after the press: ${name}`, async () => {
    const app = shop(cart);
    await app.review();
    assert.equal(app.removed(), null);
    assert.equal(app.customized().length, cart.length, 'still in the cart');
    assert.equal((await app.add()).kind, 'applied');
    assert.deepEqual(app.customized(), ['1111×1']);
    assert.deepEqual(app.removed(), removed);
  });

for (const refusal of [422, 503])
  test(`an Add that Shopify refuses or doesn’t answer (${refusal}) writes nothing down`, async () => {
    const app = shop([{ product: '222', quantity: 1, state: 'gone' }], { refusal });
    await app.review();
    await assert.rejects(app.add());
    assert.equal(app.removed(), null);
  });

test('one item that can’t be ordered never takes two good ones with it', async () => {
  const app = shop([
    { product: '222', quantity: 2 },
    { product: '333', quantity: 1, state: 'gone' },
    { product: '444', quantity: 4 },
  ]);
  await app.review();
  await app.add();
  assert.deepEqual(app.customized(), ['2221×2', '4441×4', '1111×1']);
  assert.deepEqual(app.removed(), [1, 'Product 333']);
});

const soldOut = product('222', {
  variants: product('222').variants.map((variant) => ({ ...variant, available: false })),
});
for (const [name, config] of [
  ['sold out', soldOut],
  ['with a deleted size', product('222', { variants: product('999').variants })],
  ['without this artwork choice', product('222', { placements: [] })],
  ['not ready', product('222', { ready: false })],
  ['taken off', Response.json({ code: 'NOT_FOUND' }, { status: 404 })],
  ['deleted or a draft in Shopify', Response.json({ code: 'PRODUCT_UNAVAILABLE' }, { status: 410 })],
] as [string, BuyerConfig | Response][])
  test(`an item whose product is ${name} leaves, and the good one beside it stays`, async () => {
    const app = shop(
      [
        { product: '222', quantity: 2 },
        { product: '333', quantity: 1 },
      ],
      { config: (id) => (id === '222' ? config : product(id)) },
    );
    await app.review();
    await app.add();
    assert.deepEqual(app.customized(), ['3331×1', '1111×1']);
    assert.deepEqual(app.removed(), [2, null]);
  });

for (const [name, options] of [
  ['the cart check', { cartState: () => Response.json({ code: 'UNAVAILABLE' }, { status: 503 }) }],
  [
    'an item’s product',
    { config: (id: string) => (id === '222' ? Response.json({ code: 'UNAVAILABLE' }, { status: 503 }) : product(id)) },
  ],
  [
    'a country or currency the shop doesn’t serve',
    {
      config: (id: string) =>
        id === '222' ? Response.json({ code: 'UNSUPPORTED_MARKET' }, { status: 422 }) : product(id),
    },
  ],
  [
    'an answer that leaves an item out',
    { cartState: () => Response.json({ groups: [], labels: {}, renewable: false, items: [] }) },
  ],
  [
    'the design of an item that stays',
    {
      cartState: () =>
        Response.json({ groups: [], labels: {}, renewable: false, items: [{ key: 'custom-0', state: 'keep' }] }),
    },
  ],
] as [string, Parameters<typeof shop>[1]][])
  test(`no answer about ${name} removes nothing, and another try works`, async () => {
    let failing = true;
    const app = shop([{ product: '222', quantity: 1 }], {
      config: (id) => (failing && options?.config ? options.config(id) : product(id)),
      cartState: () => (failing ? options?.cartState?.() : undefined),
    });
    await assert.rejects(app.review());
    await assert.rejects(app.add());
    assert.deepEqual(app.customized(), ['2221×1']);
    assert.deepEqual(app.writes, []);
    assert.deepEqual(app.repairs, [], 'an inline error, no other screen');
    failing = false;
    await app.review();
    assert.equal(app.removed(), null);
    await app.add();
    assert.deepEqual(app.customized(), ['2221×1', '1111×1']);
    assert.equal(app.removed(), null);
  });

test('an edited item whose cart line vanished is added as a new item', async () => {
  const app = shop(
    [
      { product: OWN, quantity: 1 },
      { product: '222', quantity: 1 },
    ],
    { editing: true },
  );
  app.native(0, 0);
  await app.review();
  assert.equal((await app.add()).kind, 'applied');
  assert.deepEqual(app.customized(), ['2221×1', '1111×1']);
  assert.equal(app.removed(), null);
  assert.deepEqual(app.repairs, []);
});

test('an edited item replaces its own line, and a quantity changed in the cart is handed to the Designer', async () => {
  const app = shop([{ product: OWN, quantity: 1 }], { editing: true });
  await app.review();
  assert.deepEqual(app.followed, []);
  app.native(0, 6);
  await app.review();
  assert.deepEqual(app.followed, [6]);
  await app.add();
  assert.deepEqual(app.customized(), ['1111×1'], 'the quantity of the Designer, which followed or was edited');
  assert.equal(app.removed(), null, 'its own line is replaced, not removed');
});

test('taking an own item out lists the items that can’t stay beside the rest', async () => {
  const app = shop(
    [
      { product: OWN, quantity: 1 },
      { product: '222', quantity: 2 },
      { product: '333', quantity: 3, state: 'named' },
      { product: '444', quantity: 4, state: 'gone' },
    ],
    { editing: true },
  );
  const review = await app.live.prepareRemoval(groupOf({ product: OWN, quantity: 1 }));
  assert.deepEqual(
    review.removed?.map(({ quantity }) => quantity),
    [1, 3],
    'the own item and the one that can still be ordered',
  );
  assert.deepEqual(app.writes, [], 'nothing leaves before the press');
  await withWindow(() => app.live.confirmRemoval());
  assert.deepEqual(app.customized(), ['2221×2']);
  assert.deepEqual(app.ordinary(), ORDINARY);
});

test('what leaves is what the cart says at the press, not at the review', async () => {
  let lifetime = -1;
  const cart: InCart[] = [
    { product: '222', quantity: 2 },
    { product: '333', quantity: 1 },
  ];
  const app = shop(cart, { lifetime: () => (lifetime < 0 ? 40 : 300_000) });
  await app.review();
  await new Promise((resolve) => setTimeout(resolve, 60));
  // The shown price is over at the press: it is asked again, with the same total but another cart answer.
  lifetime = 1;
  app.change([{ ...cart[0]!, state: 'named' }, cart[1]!]);
  await app.add();
  assert.deepEqual(app.customized(), ['3331×1', '1111×1']);
  assert.deepEqual(app.removed(), [2, null]);
});

test('more customized cart lines than one signed set holds say so, and none is removed', async () => {
  const app = shop(Array.from({ length: 33 }, (): InCart => ({ product: '222', quantity: 1 })));
  await assert.rejects(app.review(), { code: 'CAPACITY_EXCEEDED' });
  assert.equal(app.customized().length, 33);
});
