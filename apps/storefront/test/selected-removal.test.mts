import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BuyerConfig } from '../src/buyer.ts';
import { createLiveDesignerPorts } from './live-ports.mts';
import { type AjaxItem, fetchBody, requestUrl, v3Carrier } from './support.mts';

const config: BuyerConfig = {
  version: 'm7-config-v1',
  productId: '11',
  revisionId: 'revision',
  contentHash: 'a'.repeat(64),
  methods: [],
  placements: [],
  steps: [],
  options: [],
  variants: [],
  shopCurrency: 'USD',
  geometry: { version: 'm5-geometry-v1', views: [], steps: [] },
  imageUrls: {},
  ready: true,
};
/** A cart with a customized line this session doesn't own. */
function lostSession() {
  const ordinary = { key: 'ordinary', variant_id: 101, quantity: 3, properties: { Gift: 'Yes' } };
  let items: AjaxItem[] = [
    ordinary,
    {
      key: 'custom',
      variant_id: 102,
      quantity: 2,
      properties: { _insignia_line_v3: v3Carrier('102', 1) },
    },
  ];
  const attributes: Record<string, string> = {};
  const writes: string[] = [];
  const allCalls: string[] = [];
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const live = createLiveDesignerPorts({
    source: config,
    productId: '11',
    proxyBase: '/apps/insignia',
    cartRoot: '/',
    country: 'US',
    marketId: '42',
    locale: 'en',
    storeName: 'Store',
    storage,
    fetchImpl: async (url, init = {}) => {
      const path = requestUrl(url);
      allCalls.push(path);
      assert(!path.includes('/apps/'), 'Lost-session removal must not read owned choices or mint a capability');
      if (init.method === 'POST') {
        writes.push(path);
        const body = fetchBody(init);
        if (path.endsWith('/cart/update.js')) {
          if (body.updates) items = items.filter((item) => body.updates?.[item.key] !== 0);
          if (body.attributes) Object.assign(attributes, body.attributes);
        }
      }
      return Response.json({ items, attributes, currency: 'USD' });
    },
  });
  return { live, ordinary, writes, allCalls, items: () => items };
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

test('lost-session remove-all uses only observed cart and journal, preserves ordinary lines, and writes only after confirmation', async () => {
  const { live, ordinary, writes, allCalls, items } = lostSession();
  assert.deepEqual(await live.prepareRemoval(), [{ quantity: 2 }], 'the cart names no product here');
  assert.equal(writes.length, 0);
  assert.equal(items().length, 2);
  await withWindow(() => live.confirmRemoval());
  assert.deepEqual(items(), [ordinary]);
  assert(writes.some((path) => path.endsWith('/cart/update.js')));
  assert(allCalls.every((path) => /^\/cart(?:\.js|\/)/.test(path)));
});

test('confirming a removal while another tab holds the cart lock is CART_BUSY; the retry removes the same items (#371)', async () => {
  const { live, ordinary, writes, items } = lostSession();
  await live.prepareRemoval();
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
    withWindow(() => live.confirmRemoval()),
    { code: 'CART_BUSY' },
  );
  assert.equal(writes.length, 0, 'nothing was written while the lock was held');
  release();
  await lock;
  await withWindow(() => live.confirmRemoval());
  assert.deepEqual(items(), [ordinary]);
});
