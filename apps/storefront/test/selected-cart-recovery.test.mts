import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { portFailure } from '../../../frontend/designer/src/port-failure.ts';
import type { DesignerQuoteReview } from '../../../frontend/designer/src/quote-review.ts';
import type { CartReceipt, CartRequest } from '../../../frontend/designer/src/runtime.ts';
import type { DesiredGroup } from '../src/buyer.ts';
import { shirtConfig } from './buyer-configs.mts';
import { createLiveDesignerPorts, designerAlias } from './live-ports.mts';
import {
  type AjaxBody,
  type AjaxItem,
  cartAnswer,
  fetchBody,
  lineCarriers,
  requestUrl,
  v3Carrier,
} from './support.mts';

type Hooks = {
  onAccept?(call: number, items: AjaxItem[]): Response | undefined | void;
  onAjaxWrite?(path: string, items: AjaxItem[], body: AjaxBody): Response | undefined | void;
  buckets?(set: number): { variantId: string; quantity: number; properties: Record<string, string> }[];
  initial?: AjaxItem[];
  hash?(proposal: number): string;
  onCartState?(): Response | undefined;
  company?: 'volume-price' | 'outside-catalog';
  storage?: Record<string, string>;
};
const cap: DesiredGroup = {
  configRevisionId: 'cap-revision',
  revisionContentHash: 'a'.repeat(64),
  productId: '333',
  design: {
    placements: [
      { placementId: 'front', methodId: 'print', stepId: 'small', artwork: { kind: 'deferred', intentId: 'cap' } },
    ],
    options: [],
  },
  variants: [{ variantId: '303', quantity: 1 }],
};
const ordinaryItem = (key: string): AjaxItem => ({ key, variant_id: 7, quantity: 1, properties: {} });

function fixture(hooks: Hooks = {}) {
  const values = new Map<string, string>(Object.entries(hooks.storage ?? {}));
  let items: AjaxItem[] = structuredClone(hooks.initial ?? []);
  const proposed: string[] = [];
  const accepted: string[] = [];
  const unresolved: CartRequest[] = [];
  const reviews: DesignerQuoteReview[] = [];
  let proposedGroups: DesiredGroup[] = [];
  const live = createLiveDesignerPorts({
    source: shirtConfig,
    productId: '111',
    proxyBase: '/apps/insignia',
    cartRoot: '/',
    country: 'US',
    marketId: '42',
    ...(hooks.company && { companyLocationId: '77' }),
    locale: 'en',
    storeName: 'Store',
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) },
    onReview: (review) => void reviews.push(review),
    onUnresolvedWrite: (request) => void unresolved.push(request),
    fetchImpl: async (url, init = {}) => {
      const path = new URL(requestUrl(url), 'https://fixture.test').pathname;
      const body = fetchBody(init);
      if (path.endsWith('/sessions'))
        return Response.json({
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
      if (path.endsWith('/config'))
        return Response.json(
          requestUrl(url).includes('productId=333')
            ? { ...shirtConfig, productId: '333', title: 'Cap', handle: 'cap' }
            : { ...shirtConfig, handle: 'shirt' },
        );
      if (path.endsWith('/products/shirt.js')) return Response.json({ variants: [{ id: 101, price: 1000 }] });
      if (path.endsWith('/products/cap.js') && hooks.company === 'outside-catalog')
        return new Response('<!doctype html>', { status: 404 });
      if (path.endsWith('/products/cap.js'))
        return Response.json({
          variants: [{ id: 101, price: 900, quantity_price_breaks: [{ minimum_quantity: 10, price: 800 }] }],
        });
      if (/\/designs\/[^/]+$/.test(path))
        return Response.json({ id: path.split('/').at(-1), version: 1, value: JSON.parse(String(init.body)).group });
      if (path.endsWith('/cart-state')) {
        const answer = hooks.onCartState?.();
        if (answer) return answer;
        return Response.json(
          cartAnswer(JSON.parse(String(init.body)).lines, hooks.company ? [cap, ...proposedGroups] : []),
        );
      }
      if (path.endsWith('/quote-proposals')) {
        const proposalId = `11111111-1111-4111-8111-${String(proposed.length + 1).padStart(12, '0')}`;
        proposed.push(proposalId);
        proposedGroups = JSON.parse(String(init.body)).groups;
        return Response.json({
          proposalId,
          hash: hooks.hash?.(proposed.length) ?? 'b'.repeat(64),
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          currency: 'USD',
          exponent: 2,
          customizedQuantity: 1,
          totalMinor: '1500',
          groups: [
            {
              productId: '111',
              selection: proposedGroups[0],
              quantity: 1,
              setupMinor: '0',
              customizationUnitMinor: '500',
              baseTotalMinor: '1000',
              totalMinor: '1500',
            },
          ],
          changedGroups: [],
        });
      }
      if (path.endsWith('/accept')) {
        const proposalId = path.split('/').at(-2) ?? '';
        accepted.push(proposalId);
        const answer = hooks.onAccept?.(accepted.length, items);
        if (answer) return answer;
        return Response.json({
          quoteId: '33333333-3333-4333-8333-333333333333',
          setId: '44444444-4444-4444-8444-444444444444',
          validThroughDay: 30000,
          applicationId: '22222222-2222-4222-8222-222222222222',
          buckets: hooks.buckets?.(proposed.indexOf(proposalId) + 2) ?? [
            {
              variantId: '101',
              quantity: 1,
              properties: { _insignia_line_v3: v3Carrier('101', proposed.indexOf(proposalId) + 2) },
            },
          ],
          desired: proposedGroups,
        });
      }
      if (path.endsWith('/confirm'))
        return Response.json({ id: '22222222-2222-4222-8222-222222222222', status: 'APPLIED' });
      if (init.method === 'POST') {
        const answer = hooks.onAjaxWrite?.(path, items, body);
        if (answer) return answer;
        if (path.endsWith('/cart/update.js')) {
          if (body.updates) items = items.filter((item) => body.updates?.[item.key] !== 0);
        } else if (path.endsWith('/cart/change.js')) {
          items = items.map((item) =>
            item.key === body.id
              ? {
                  ...item,
                  key: `changed-${proposed.length}-${items.length}`,
                  quantity: body.quantity ?? item.quantity,
                  properties: body.properties ?? item.properties,
                }
              : item,
          );
        } else if (path.endsWith('/cart/add.js'))
          for (const item of body.items ?? [])
            items.push({
              key: `line-${proposed.length}-${items.length}`,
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
    operation: 'added',
    artworks: [],
    signal: new AbortController().signal,
    design: {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      options: [],
      prints: [{ id: designerAlias('front'), artworkId: 'later', size: 0, method: designerAlias('print') }],
      quantities: {},
      variants: [{ variantId: '101', quantity: 1 }],
    },
  };
  return {
    live,
    request,
    proposed,
    accepted,
    unresolved,
    reviews,
    groups: () => proposedGroups,
    get items() {
      return items;
    },
    customized: () => items.filter((item) => item.properties._insignia_line_v3),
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
const reviewRequired = (error: { reviewRequired?: boolean }) => error.reviewRequired === true;

test('a cart changed while the accept was in flight re-proposes; the next Add accepts the fresh proposal (#338)', async () => {
  const app = fixture({
    onAccept: (call, items) => {
      if (call === 1) items.push(ordinaryItem('7:theme-drawer'));
    },
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
    'the Designer returns to Review with a quote for the current cart',
  );
  assert.equal(app.proposed.length, 2, 'a fresh proposal against the refreshed cart');
  assert.equal(app.customized().length, 0);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.deepEqual(app.accepted, app.proposed, 'the second Add accepts the fresh proposal, not the cached one');
  assert.equal(app.customized().length, 1);
  assert.equal(app.customized()[0]?.properties._customized_label, 'Customized: Front');
  assert.equal(app.items.length, 2, 'the ordinary line added meanwhile is kept');
});

test('after an accept timeout a cart change is still caught and the next Add runs a fresh proposal (#338)', async () => {
  const app = fixture({
    onAccept: (call) => {
      if (call === 1) throw new DOMException('The operation timed out.', 'TimeoutError');
    },
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(withWindow(() => app.live.ports.cart.commit(app.request)));
  app.items.push(ordinaryItem('7:theme-drawer'));
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
  );
  assert.equal(app.proposed.length, 2);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.equal(app.accepted.at(-1), app.proposed[1]);
  assert.equal(app.customized().length, 1);
});

test('an unknown cart outcome offers repair in the Designer even with no customized line, and repair unblocks Add (#339)', async () => {
  let interrupt = true;
  const app = fixture({
    onAjaxWrite: (path) => {
      if (interrupt && path.endsWith('/cart/add.js'))
        throw new DOMException('The user aborted a request.', 'AbortError');
    },
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(withWindow(() => app.live.ports.cart.commit(app.request)));
  assert.equal(app.unresolved.length, 1, 'repair (remove all) is offered although no customized line is visible');
  interrupt = false;
  await app.live.prepareRemoval();
  await withWindow(() => app.live.confirmRemoval());
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
  );
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.equal(app.customized().length, 1);
});

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const setDigest = (set: number) => digest(v3Carrier('101', set).slice(0, 236));
/** What a page of Shopify version 47 or 55 leaves in the tab: the flag and the intent. */
const leftBehind = (intent: object | null, flag = '1') => ({
  'insignia-cart-unresolved-v2': flag,
  'insignia-cart-intent-v1': JSON.stringify(
    intent && {
      version: 2,
      phase: 'pending',
      before: digest('before'),
      goal: digest('goal'),
      abandoned: [],
      ...intent,
    },
  ),
});

test('a tab holding four tombstones can Add again after the buyer confirms the repair (#371)', async () => {
  const app = fixture({
    storage: leftBehind({
      phase: 'abandoned',
      quote: setDigest(5),
      abandoned: [5, 6, 7, 8].map((set) => ({ set: setDigest(set), at: Date.now() })),
    }),
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(withWindow(() => app.live.ports.cart.commit(app.request)));
  assert.equal(app.unresolved.length, 1, 'the blocked tab offers the repair');
  await app.live.prepareRemoval();
  await withWindow(() => app.live.confirmRemoval());
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
  );
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied', 'the tab is no longer blocked');
  assert.equal(app.customized().length, 1);
});

for (const quote of [setDigest(5), digest('')])
  test(`an unanswered ${quote === digest('') ? 'removal' : 'Add'} of an earlier version is repaired by this one`, async () => {
    const app = fixture({ storage: leftBehind({ quote }) });
    await app.live.ports.review!.prepare(app.request);
    await assert.rejects(withWindow(() => app.live.ports.cart.commit(app.request)));
    assert.equal(app.unresolved.length, 1, 'it may still land, so the repair comes first');
    assert.deepEqual(app.items, [], 'nothing is written before that');
    await app.live.prepareRemoval();
    await withWindow(() => app.live.confirmRemoval());
    await assert.rejects(
      withWindow(() => app.live.ports.cart.commit(app.request)),
      reviewRequired,
    );
    const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
    assert.equal((receipt as CartReceipt).kind, 'applied');
    assert.equal(app.customized().length, 1);
  });

test('the flag of an earlier version without an intent blocks nothing', async () => {
  const app = fixture({ storage: leftBehind(null) });
  await app.live.ports.review!.prepare(app.request);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.equal(app.customized().length, 1);
});

test('a foreign edit racing the final removal still reports the exactly landed lines as applied', async () => {
  const app = fixture({
    initial: [
      { key: 'line-old', variant_id: 101, quantity: 1, properties: { _insignia_line_v3: v3Carrier('101', 9) } },
    ],
    onAjaxWrite: (path, items) => {
      if (path.endsWith('/cart/update.js')) items.push(ordinaryItem('7:other-tab'));
    },
  });
  await app.live.ports.review!.prepare(app.request);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.equal(app.proposed.length, 1, 'no second review of a design that is already in the cart');
  assert.deepEqual(
    app.customized().map((line) => line.key),
    ['line-1-1'],
    'the old line was replaced by the accepted one',
  );
});

for (const company of ['volume-price', 'outside-catalog'] as const)
  test(`for a company, a product in the cart that it can’t have customized leaves, not an unreadable price (${company})`, async () => {
    const app = fixture({
      company,
      initial: [
        { key: 'line-a', variant_id: 303, quantity: 1, properties: { _insignia_line_v3: v3Carrier('303', 8) } },
      ],
    });
    await app.live.ports.review!.prepare(app.request);
    assert.deepEqual(
      app.groups().map(({ productId }) => productId),
      ['111'],
    );
  });

test('a cart that could not be checked is no item that must go: nothing is removed and another try works (#1301)', async () => {
  let down = true;
  const app = fixture({
    initial: [{ key: 'line-a', variant_id: 101, quantity: 1, properties: { _insignia_line_v3: v3Carrier('101', 8) } }],
    onCartState: () =>
      down ? Response.json({ code: 'UNAVAILABLE', message: 'Unavailable' }, { status: 503 }) : undefined,
  });
  for (const attempt of [
    () => app.live.ports.review!.prepare(app.request),
    () => app.live.ports.cart.commit(app.request),
  ])
    await assert.rejects(attempt, (error) => portFailure(error).code === 'UNAVAILABLE');
  assert.deepEqual(app.unresolved, []);
  assert.equal(app.items.length, 1);
  down = false;
  await app.live.ports.review!.prepare(app.request);
  assert.equal(app.items.length, 1);
});

const refusal = (description: string) =>
  Response.json({ status: 422, message: 'Cart Error', description }, { status: 422 });

test("a stock refusal shows Shopify's explanation, and the next Add asks for a new set at the same prices (B2)", async () => {
  let refuse = true;
  const app = fixture({
    onAjaxWrite: (path) => (refuse && path.endsWith('/cart/add.js') ? refusal('Only 0 left in stock.') : undefined),
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    (error: { cartRejected?: boolean; stock?: boolean; detail?: string }) =>
      error.cartRejected === true && error.stock === true && error.detail === 'Only 0 left in stock.',
  );
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    (error: { cartRejected?: boolean; stock?: boolean; reviewRequired?: boolean }) =>
      error.cartRejected === true && error.stock === true && !error.reviewRequired,
  );
  assert.equal(app.proposed.length, 2, 'the refused set is not reapplied');
  refuse = false;
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.deepEqual(app.accepted, app.proposed, 'each press accepts its own offer');
});

test('after a stock refusal, new prices are shown before anything is added', async () => {
  let refuse = true;
  const app = fixture({
    hash: (proposal) => (proposal === 1 ? 'b' : 'c').repeat(64),
    onAjaxWrite: (path) => (refuse && path.endsWith('/cart/add.js') ? refusal('Only 0 left in stock.') : undefined),
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    (error: { cartRejected?: boolean }) => error.cartRejected === true,
  );
  refuse = false;
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
  );
  assert.equal(app.accepted.length, 1);
  assert.deepEqual(app.customized(), []);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
});

test('after a partially refused add the cart holds one set again, so the next Add works (B1)', async () => {
  let refuse = true;
  const retained = (set: number) =>
    lineCarriers(
      [
        { variantId: '101', unitMinor: '1000' },
        { variantId: '102', unitMinor: '1000' },
      ],
      { set },
    ).carriers;
  const app = fixture({
    initial: [
      { key: 'line-old', variant_id: 101, quantity: 1, properties: { _insignia_line_v3: v3Carrier('101', 9) } },
    ],
    buckets: (set) =>
      retained(set).map((carrier, index) => ({
        variantId: String(101 + index),
        quantity: 1,
        properties: { _insignia_line_v3: carrier ?? '' },
      })),
    onAjaxWrite: (path, items, body) => {
      if (!refuse || !path.endsWith('/cart/add.js')) return undefined;
      for (const item of body.items ?? []) {
        if (String(item.id) === '102') return refusal('Only 0 left in stock.');
        items.push({
          key: `partial-${items.length}`,
          variant_id: item.id,
          quantity: item.quantity,
          properties: item.properties,
        });
      }
      return undefined;
    },
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    (error: { cartRejected?: boolean }) => error.cartRejected === true,
  );
  assert.deepEqual(
    app.customized().map((line) => line.properties._insignia_line_v3),
    [v3Carrier('101', 9)],
    'the buyer keeps exactly the lines they had',
  );
  refuse = false;
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
});

test('a refusal that is not about stock is never presented as stock (NB3)', async () => {
  const app = fixture({
    onAjaxWrite: (path) =>
      path.endsWith('/cart/add.js') ? Response.json({ status: 429 }, { status: 429 }) : undefined,
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    (error: { cartRejected?: boolean; stock?: boolean; detail?: string }) =>
      error.cartRejected === true && error.stock === false && error.detail === undefined,
  );
});

test("an undone partial add is passed on without Shopify's detail, so its copy is ours (#643)", async () => {
  const app = fixture({
    onAjaxWrite: (path, items, body) => {
      if (!path.endsWith('/cart/add.js')) return undefined;
      for (const item of body.items ?? [])
        items.push({ key: `landed-${items.length}`, variant_id: item.id, quantity: 50, properties: item.properties });
      return refusal('Only 50 items were added to your cart due to availability.');
    },
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    (error: { cartRejected?: boolean; undone?: string; detail?: string }) =>
      error.cartRejected === true && error.undone === 'stock' && error.detail === undefined,
  );
  assert.deepEqual(app.customized(), [], 'the cart ends with nothing from the refused set');
});

test('a cart lock held by another tab is CART_BUSY, and the retry applies the same accepted set (#337)', async () => {
  const app = fixture();
  await app.live.ports.review!.prepare(app.request);
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const lock = navigator.locks.request(
    'insignia-customized-cart-v2',
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        held();
      }),
  );
  await holding;
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    { code: 'CART_BUSY' },
  );
  assert.equal(app.customized().length, 0, 'nothing was written while the lock was held');
  release();
  await lock;
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.equal(app.accepted.length, 1, 'the retry reuses the accepted set instead of signing another');
  assert.equal(app.customized().length, 1);
});

test('a plain 409 REVIEW_REQUIRED at acceptance re-reviews; the next Add accepts the fresh proposal, never the same one (#337)', async () => {
  const app = fixture({
    onAccept: (call) =>
      call === 1
        ? Response.json({ code: 'REVIEW_REQUIRED', message: 'Review required', requestId: 'r' }, { status: 409 })
        : undefined,
  });
  await app.live.ports.review!.prepare(app.request);
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
  );
  assert.equal(app.proposed.length, 2, 'the current terms are proposed again');
  assert.equal(app.customized().length, 0);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.deepEqual(app.accepted, app.proposed, 'the rejected acceptance is never resent');
  assert.equal(app.customized().length, 1);
});

test('a cart changed by the tab that held the lock is re-reviewed after CART_BUSY, never reapplied (#337)', async () => {
  const app = fixture();
  await app.live.ports.review!.prepare(app.request);
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const lock = navigator.locks.request(
    'insignia-customized-cart-v2',
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        held();
      }),
  );
  await holding;
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    { code: 'CART_BUSY' },
  );
  app.items.push(ordinaryItem('7:other-tab'));
  release();
  await lock;
  await assert.rejects(
    withWindow(() => app.live.ports.cart.commit(app.request)),
    reviewRequired,
  );
  assert.equal(app.customized().length, 0, 'the accepted set was not applied to the changed cart');
  assert.equal(app.proposed.length, 2, 'the changed cart is proposed again');
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal((receipt as CartReceipt).kind, 'applied');
  assert.equal(app.accepted.at(-1), app.proposed[1]);
  assert.equal(app.customized().length, 1);
  assert.equal(app.items.length, 2, "the other tab's line is kept");
});
