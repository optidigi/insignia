import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { CartBucket, CartMutationIntent } from '../src/cart.ts';
import { createAjaxCartAdapter } from '../src/cart.ts';
import { type AjaxItem, ajaxBody, fetchBody, lineCarriers, requestUrl, required, serverPort } from './support.mts';

/** Replaces the final character with a different one, so the tamper can never be a no-op. */
function alterLastChar(value: string): string {
  const altered = `${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`;
  assert.notEqual(altered, value);
  return altered;
}

const LINE = '_insignia_line_v3';
const signed = lineCarriers([
  { variantId: '42', unitMinor: '3033' },
  { variantId: '42', unitMinor: '3034' },
]);
const fresh = lineCarriers([{ variantId: '42', unitMinor: '3033' }], { set: 2 });
const carrier = required(signed.carriers[0]);
const ordinary = { key: '42:ordinary', variant_id: 42, quantity: 3, properties: { Gift: 'Yes' } };
/** A leftover historical v2 line: still owned, so an apply replaces it. */
const old = {
  key: '42:old-member',
  variant_id: 42,
  quantity: 1,
  properties: { _insignia_quote_v2: 'old', _insignia_member_v2: 'old-member' },
};
const desired: [CartBucket] = [
  {
    variantId: 'gid://shopify/ProductVariant/42',
    quantity: 2,
    properties: { [LINE]: carrier },
  },
];
const freshDesired = (): CartBucket[] => [
  { ...required(desired[0]), properties: { [LINE]: required(fresh.carriers[0]) } },
];
type ProviderCall = { url: string; method: string; body?: ReturnType<typeof fetchBody> };
function provider(
  initial: AjaxItem[] = [ordinary, old],
  hook?: (
    input: Omit<ProviderCall, 'body'> & {
      body: ReturnType<typeof fetchBody>;
      items: AjaxItem[];
      attributes: Record<string, string>;
      requests: ProviderCall[];
    },
  ) => Response | undefined | Promise<Response | undefined>,
  initialAttributes: Record<string, string> = {},
) {
  let items = structuredClone(initial);
  const attributes = structuredClone(initialAttributes);
  const requests: ProviderCall[] = [];
  let added = 0; // Shopify line keys stay unique across adds
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = requestUrl(input);
    const body = fetchBody(init);
    requests.push({ url, method: init.method ?? 'GET', body: init.body ? body : undefined });
    if (hook) {
      const result = await hook({ url, method: init.method ?? 'GET', body, items, attributes, requests });
      if (result) return result;
    }
    if (url.endsWith('cart/update.js')) {
      // Like Shopify: a positive quantity resizes the line by key, zero removes it.
      if (body.updates)
        items = items
          .map((item) => {
            const quantity = body.updates?.[item.key];
            return quantity === undefined ? item : { ...item, quantity };
          })
          .filter((item) => item.quantity !== 0);
      if (body.attributes) Object.assign(attributes, body.attributes);
    }
    if (url.endsWith('cart/change.js')) {
      // Like Shopify: properties are replaced in place, the line keeps its position and gets a new key.
      items = items
        .map((item) =>
          item.key === body.id
            ? {
                ...item,
                key: `${item.variant_id}:changed-${added++}`,
                quantity: body.quantity ?? item.quantity,
                properties: body.properties ?? item.properties,
              }
            : item,
        )
        .filter((item) => item.quantity !== 0);
    }
    if (url.endsWith('cart/add.js'))
      items.push(
        ...required(body.items).map((item) => ({
          key: `${item.id}:new-${added++}`,
          variant_id: Number(item.id),
          quantity: item.quantity,
          properties: item.properties,
        })),
      );
    return Response.json({ items, attributes, currency: 'EUR' });
  };
  return {
    fetchImpl,
    requests,
    get items() {
      return items;
    },
  };
}
test('replaces owned lines by current key and applies the exact v3 vector with no cart attribute write', async () => {
  const remote = provider();
  const cart = createAjaxCartAdapter({ root: '/nl/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    required(result.cart).ordinary.map((item) => item.quantity),
    [3],
  );
  assert.deepEqual(
    remote.requests.filter((r) => r.method === 'POST'),
    [
      {
        url: '/nl/cart/add.js',
        method: 'POST',
        body: { items: [{ id: '42', quantity: 2, properties: required(desired[0]).properties }] },
      },
      {
        url: '/nl/cart/update.js',
        method: 'POST',
        body: { updates: { '42:old-member': 0 } },
      },
    ],
  );
  // One read before writing and one verifying the added lines before anything is removed; the removal write
  // returns the complete cart and serves as its own witness. Each line carries its own authorization: no
  // attribute write.
  assert.deepEqual(
    remote.requests.slice(1).map((r) => r.url),
    ['/nl/cart.js', '/nl/cart/add.js', '/nl/cart.js', '/nl/cart/update.js'],
  );
});

test('a leftover v2 quote attribute is cleared inside the removal write, never by an extra request', async () => {
  const remote = provider([ordinary], undefined, { _insignia_quote_v2: 'stale', Gift: 'keep' });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    remote.requests.filter((r) => r.method === 'POST').map((r) => [r.url, r.body]),
    [
      ['/cart/add.js', { items: [{ id: '42', quantity: 2, properties: { [LINE]: carrier } }] }],
      ['/cart/update.js', { updates: {}, attributes: { _insignia_quote_v2: '' } }],
    ],
  );
  assert.deepEqual(required(result.cart).attributes, { Gift: 'keep' });
});

test('lost acknowledgement refetches observed effects but never automatically redispatches', async () => {
  const remote = provider([], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js')) {
      items.push({
        key: '42:effect',
        variant_id: 42,
        // A partial effect: a complete one is the goal and reconciles as applied (see lost add acknowledgement).
        quantity: required(required(body.items)[0]).quantity - 1,
        properties: required(required(body.items)[0]).properties,
      });
      throw new Error('connection lost after effect');
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.status, 'review_required');
  assert.equal(result.reason, 'mutation_unresolved');
  assert.equal(required(result.cart).customized.length, 1);
  await cart.apply([{ ...required(desired[0]), quantity: 3 }], {
    expectedFingerprint: required(result.cart).fingerprint,
  });
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 1);
});

test('external edits invalidate review before any mutation', async () => {
  let reads = 0;
  const remote = provider([ordinary, old], ({ url, items }) => {
    if (url.endsWith('cart.js') && ++reads === 2) required(items[0]).quantity = 4;
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/fr-ca/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.reason, 'cart_changed');
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 0);
});

test('inventory clipping never reports exact application success and takes the clipped line out again', async () => {
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js')) {
      items.push({
        key: '42:clipped',
        variant_id: 42,
        quantity: 1,
        properties: required(required(body.items)[0]).properties,
      });
      return Response.json({ items });
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.reason, 'vector_mismatch');
  assert.deepEqual(required(result.cart).customized, [], 'the cart is back at its starting lines');
});

test('ordinary changes during the removal keep the applied lines; malformed v2 markers are repairable', async () => {
  const malformed = { ...old, properties: { _insignia_member_v2: '' } };
  // The removal write's own complete-cart response is the witness.
  const remote = provider([ordinary, malformed], ({ url, items }) => {
    if (url.endsWith('cart/update.js')) required(items[0]).quantity = 8;
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  assert.equal(initial.customized.length, 1);
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    remote.requests.filter((r) => r.method === 'POST').map((r) => r.url),
    ['/cart/add.js', '/cart/update.js'],
  );
  assert.deepEqual(
    required(result.cart).customized.map((line) => line.properties[LINE]),
    [carrier],
  );
});

test('remote roots, unsafe variants, duplicate carriers, mixed sets and extra properties fail before effects', async () => {
  assert.throws(() => createAjaxCartAdapter({ root: '//evil.example/' }), /locale/);
  assert.throws(() => createAjaxCartAdapter({ root: '/en/?redirect=evil' }), /locale/);
  const remote = provider();
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  await assert.rejects(
    // @ts-expect-error Deliberately reject unsafe numeric variant input at the runtime boundary.
    cart.apply([{ ...required(desired[0]), variantId: 9007199254740992 }], { expectedFingerprint: '' }),
    /variant/,
  );
  await assert.rejects(cart.apply([required(desired[0]), required(desired[0])], { expectedFingerprint: '' }), /vector/);
  await assert.rejects(
    cart.apply(
      [required(desired[0]), { ...required(desired[0]), properties: { [LINE]: required(fresh.carriers[0]) } }],
      { expectedFingerprint: '' },
    ),
    /vector/,
  );
  // Two lines of one set differ only after the shared 236-character prefix.
  assert.equal(required(signed.carriers[1]).slice(0, 236), carrier.slice(0, 236));
  const invalid: Record<string, string>[] = [
    { [LINE]: carrier, _insignia_member_v2: 'member-0' },
    { [LINE]: carrier, Summary: 'x' },
    { [LINE]: signed.prefix },
    { _insignia_quote_v2: 'new', _insignia_member_v2: 'member-0' },
  ];
  for (const properties of invalid)
    await assert.rejects(cart.apply([{ ...required(desired[0]), properties }], { expectedFingerprint: '' }), /vector/);
  assert.equal(remote.requests.length, 0);
});

test('already-applied vector succeeds without duplicate addition and empty vector removes customization only', async () => {
  const line = { ...old, quantity: 2, properties: required(desired[0]).properties };
  const remote = provider([ordinary, line]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  assert.equal((await cart.apply(desired, { expectedFingerprint: initial.fingerprint })).status, 'applied');
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 0);
  const removed = await cart.apply([], { expectedFingerprint: initial.fingerprint });
  assert.equal(removed.status, 'applied');
  assert.equal(required(removed.cart).ordinary.length, 1);
  assert.equal(required(removed.cart).customized.length, 0);
});

test('oversized vectors are rejected before dispatch', async () => {
  const remote = provider();
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const many = lineCarriers(Array.from({ length: 32 }, (_, i) => ({ variantId: String(42 + i), unitMinor: '1' })));
  const bucket = (index: number) => ({
    variantId: String(42 + index),
    quantity: 1,
    properties: { [LINE]: required(many.carriers[index]) },
  });
  const buckets = many.carriers.map((_, i) => bucket(i));
  const extra = { ...bucket(0), properties: { [LINE]: alterLastChar(required(many.carriers[0])) } };
  await assert.rejects(cart.apply([...buckets, extra], { expectedFingerprint: '' }), /vector/);
  await assert.rejects(
    cart.apply(
      [
        { ...bucket(0), quantity: 6000 },
        { ...bucket(1), quantity: 4001 },
      ],
      { expectedFingerprint: '' },
    ),
    /vector/,
  );
  await assert.rejects(cart.apply([{ ...bucket(0), quantity: 10001 }], { expectedFingerprint: '' }), /vector/);
  await assert.rejects(
    cart.apply([{ ...bucket(0), properties: { [LINE]: `${carrier}${'A'.repeat(70000)}` } }], {
      expectedFingerprint: '',
    }),
    /payload|properties/,
  );
  assert.equal(remote.requests.length, 0);
});

test('uncertain dispatch persists across adapter recreation without storing cart or authorization', async () => {
  let unresolved = false;
  const journal = {
    readUnresolved: () => unresolved,
    writeUnresolved: (value: boolean) => {
      unresolved = value;
    },
  };
  const remote = provider([], ({ url }) => {
    if (url.endsWith('cart/add.js')) throw new Error('unknown delivery');
    return undefined;
  });
  const first = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const initial = await first.read();
  assert.equal(
    (await first.apply(desired, { expectedFingerprint: initial.fingerprint })).reason,
    'mutation_unresolved',
  );
  assert.equal(unresolved, true);
  const reloaded = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  assert.equal(
    (await reloaded.apply(desired, { expectedFingerprint: initial.fingerprint })).reason,
    'mutation_unresolved',
  );
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 1);
});

test('an unwritable uncertainty journal prevents dispatch; acknowledged application clears the flag', async () => {
  const remote = provider([]);
  const denied = createAjaxCartAdapter({
    root: '/',
    fetchImpl: remote.fetchImpl,
    journal: {
      readUnresolved: () => false,
      writeUnresolved: () => {
        throw new Error('storage denied');
      },
    },
  });
  const initial = await denied.read();
  assert.equal((await denied.apply(desired, { expectedFingerprint: initial.fingerprint })).status, 'review_required');
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 0);
  const journalWrites: boolean[] = [];
  const acknowledged = createAjaxCartAdapter({
    root: '/',
    fetchImpl: remote.fetchImpl,
    journal: { readUnresolved: () => false, writeUnresolved: (value) => journalWrites.push(value) },
  });
  assert.equal((await acknowledged.apply(desired, { expectedFingerprint: initial.fingerprint })).status, 'applied');
  assert.deepEqual(journalWrites, [true, false]);
});

test('real HTTP lost-response reconciliation observes effect and persists the no-redispatch latch', async () => {
  const { createServer } = await import('node:http');
  const items: AjaxItem[] = [];
  let writes = 0;
  let unresolved = false;
  const server = createServer(async (request, response) => {
    if (request.url === '/nl/cart/add.js') {
      let text = '';
      for await (const chunk of request) text += chunk;
      const added = required(required(ajaxBody(JSON.parse(text)).items)[0]);
      items.push({
        key: '42:http-effect',
        variant_id: added.id,
        // Partial effect (inventory-clipped) with a lost response: observable, never the goal.
        quantity: added.quantity - 1,
        properties: added.properties,
      });
      writes++;
      response.destroy();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ items, currency: 'EUR' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const base = `http://127.0.0.1:${serverPort(server)}`;
    const cart = createAjaxCartAdapter({
      root: '/nl/',
      fetchImpl: (path, init) => fetch(base + path, init),
      journal: {
        readUnresolved: () => unresolved,
        writeUnresolved: (value) => {
          unresolved = value;
        },
      },
    });
    const initial = await cart.read();
    const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
    assert.equal(result.reason, 'mutation_unresolved');
    assert.equal(required(required(result.cart).customized[0]).quantity, 1);
    assert.equal(unresolved, true);
    await cart.apply(desired, { expectedFingerprint: required(result.cart).fingerprint });
    assert.equal(writes, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test('ordinary scalar properties remain exact rather than coercing or rejecting valid cart metadata', async () => {
  const scalars = { Gift: true, Copies: 2, Note: null, Text: 'true' };
  const remote = provider([{ ...ordinary, properties: scalars }, old]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await cart.read();
  assert.deepEqual(required(initial.ordinary[0]).properties, scalars);
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(required(required(result.cart).ordinary[0]).properties, scalars);
});

test('independent same-page adapters cannot overlap cart application across locale roots', async () => {
  let release: () => void = () => {
    throw new Error('Missing release gate');
  };
  let entered: () => void = () => {
    throw new Error('Missing entered gate');
  };
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let hold = false;
  const remote = provider([], async ({ url }) => {
    if (hold && url.endsWith('cart.js')) {
      hold = false;
      entered();
      await gate;
    }
    return undefined;
  });
  const first = createAjaxCartAdapter({ root: '/nl/', fetchImpl: remote.fetchImpl });
  const second = createAjaxCartAdapter({ root: '/en/', fetchImpl: remote.fetchImpl });
  const initial = await first.read();
  hold = true;
  const pending = first.apply(desired, { expectedFingerprint: initial.fingerprint });
  await started;
  try {
    const concurrent = await second.apply(desired, { expectedFingerprint: initial.fingerprint });
    assert.equal(concurrent.reason, 'busy');
    assert.equal(remote.requests.filter((request) => request.method === 'POST').length, 0);
  } finally {
    release();
  }
  assert.equal((await pending).status, 'applied');
  const after = await second.read();
  assert.equal((await second.apply(desired, { expectedFingerprint: after.fingerprint })).status, 'applied');
});

test('application releases the shared lock after read failure and accepts a pure injected nonwaiting lock', async () => {
  let failures = 0;
  const remote = provider([], ({ url }) => {
    if (url.endsWith('cart.js') && failures-- > 0) throw new Error('read unavailable');
    return undefined;
  });
  const first = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const initial = await first.read();
  failures = 2;
  assert.equal((await first.apply(desired, { expectedFingerprint: initial.fingerprint })).reason, 'cart_unavailable');
  const second = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  assert.equal((await second.apply(desired, { expectedFingerprint: initial.fingerprint })).status, 'applied');
  const denied = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, lock: { run: async () => null } });
  const count = remote.requests.length;
  assert.equal((await denied.apply(desired, { expectedFingerprint: initial.fingerprint })).reason, 'busy');
  assert.equal(remote.requests.length, count);
});

test('actual browser origin lock excludes application from a second tab across locale roots', {
  timeout: 15000,
}, async () => {
  const { createStorefrontTestServer: createServer } = await import('./support.mts');
  const { chromium } = await import('playwright');
  const server = await createServer({
    root: new URL('..', import.meta.url).pathname,
    server: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let release: () => void = () => {
    throw new Error('Missing release gate');
  };
  let entered: () => void = () => {
    throw new Error('Missing entered gate');
  };
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let blocked = false;
  let items: AjaxItem[] = [];
  const attributes: Record<string, string> = {};
  let writes = 0;
  try {
    await server.listen();
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const first = await context.newPage();
    const second = await context.newPage();
    await context.route('**/cart.js', async (route) => {
      if (blocked && route.request().frame().page() === first) {
        blocked = false;
        entered();
        await gate;
      }
      await route.fulfill({ json: { items, attributes, currency: 'EUR' } });
    });
    await context.route('**/cart/add.js', async (route) => {
      const added = required(required(ajaxBody(route.request().postDataJSON()).items)[0]);
      writes++;
      items = [{ key: '42:browser', variant_id: added.id, quantity: added.quantity, properties: added.properties }];
      await route.fulfill({ json: { items } });
    });
    await context.route('**/cart/update.js', async (route) => {
      const body = ajaxBody(route.request().postDataJSON());
      if (body.updates) items = items.filter((item) => body.updates?.[item.key] !== 0);
      Object.assign(attributes, body.attributes ?? {});
      await route.fulfill({ json: { items, attributes, currency: 'EUR' } });
    });
    const base = `http://127.0.0.1:${serverPort(server.httpServer)}`;
    await Promise.all([first.goto(base), second.goto(base)]);
    const fingerprint = await first.evaluate(async () => {
      // @ts-expect-error Vite serves the actual typed module at its browser HTTP path.
      const { createAjaxCartAdapter }: typeof import('../src/cart.ts') = await import('/src/cart.ts');
      window.testCart = createAjaxCartAdapter({ root: '/nl/' });
      return (await window.testCart.read()).fingerprint;
    });
    await second.evaluate(async () => {
      // @ts-expect-error Vite serves the actual typed module at its browser HTTP path.
      const { createAjaxCartAdapter }: typeof import('../src/cart.ts') = await import('/src/cart.ts');
      window.testCart = createAjaxCartAdapter({ root: '/en/' });
    });
    assert.equal(await first.evaluate(() => !!navigator.locks), true);
    blocked = true;
    const applying = first.evaluate(
      ({ buckets, fingerprint }) => window.testCart.apply(buckets, { expectedFingerprint: fingerprint }),
      { buckets: desired, fingerprint },
    );
    await started;
    try {
      const concurrent = await second.evaluate(
        ({ buckets, fingerprint }) => window.testCart.apply(buckets, { expectedFingerprint: fingerprint }),
        { buckets: desired, fingerprint },
      );
      assert.equal(concurrent.reason, 'busy');
      assert.equal(writes, 0);
    } finally {
      release();
    }
    assert.equal((await applying).status, 'applied');
    assert.equal(writes, 1);
    const later = await second.evaluate(async (buckets) => {
      const observed = await window.testCart.read();
      return window.testCart.apply(buckets, { expectedFingerprint: observed.fingerprint });
    }, desired);
    assert.equal(later.status, 'applied');
    assert.equal(writes, 1);
  } finally {
    release?.();
    await browser?.close();
    await server.close();
  }
});

test('the accepted vector is captured before asynchronous browser lock acquisition', async () => {
  let enter: () => void = () => {
    throw new Error('Missing enter gate');
  };
  let release: () => void = () => {
    throw new Error('Missing release gate');
  };
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const remote = provider([]);
  const cart = createAjaxCartAdapter({
    root: '/',
    fetchImpl: remote.fetchImpl,
    lock: {
      run: async (action) => {
        enter();
        await gate;
        return action();
      },
    },
  });
  const initial = await cart.read();
  const buckets = structuredClone(desired);
  const applying = cart.apply(buckets, { expectedFingerprint: initial.fingerprint });
  await started;
  required(buckets[0]).quantity = 99;
  required(buckets[0]).properties[LINE] = required(fresh.carriers[0]);
  release();
  const result = await applying;
  assert.equal(required(required(result.cart).customized[0]).quantity, 2);
  assert.equal(required(required(result.cart).customized[0]).properties[LINE], carrier);
});

test('accepted vector keeps each line carrier and writes no cart-level quote attribute', async () => {
  const remote = provider([ordinary]);
  const adapter = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await adapter.read();
  const result = await adapter.apply(desired, { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(required(result.cart).attributes, {});
  assert.deepEqual(required(required(result.cart).customized[0]).properties, { [LINE]: carrier });
  assert.deepEqual(
    remote.requests.filter((r) => r.method === 'POST').map((r) => r.url),
    ['/cart/add.js'],
  );
});

test('an Add into a cart without customization is one read, one add and one witness read', async () => {
  const remote = provider([ordinary]);
  const adapter = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await adapter.read();
  const count = remote.requests.length;
  const result = await adapter.apply(desired, { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    remote.requests.slice(count).map((r) => r.url),
    ['/cart.js', '/cart/add.js', '/cart.js'],
  );
  assert.deepEqual(required(result.cart).ordinary[0]?.properties, ordinary.properties);
});

for (const drift of ['currency', 'ordinary', 'foreign attribute', 'line'] as const) {
  test(`a witness read with a changed ${drift}: only owned lines decide the outcome, nothing stays in flight`, async () => {
    let pending = false;
    const remote = provider([ordinary], ({ url, items, attributes, requests }) => {
      if (!url.endsWith('cart.js') || !requests.some((r) => r.url.endsWith('cart/add.js'))) return undefined;
      if (drift === 'ordinary') required(items[0]).quantity++;
      if (drift === 'foreign attribute') attributes.Gift = 'Changed';
      if (drift === 'line') required(items.find((item) => item.properties[LINE])).quantity++;
      return Response.json({ items, attributes, currency: drift === 'currency' ? 'USD' : 'EUR' });
    });
    const adapter = createAjaxCartAdapter({
      root: '/',
      fetchImpl: remote.fetchImpl,
      journal: {
        readUnresolved: () => pending,
        writeUnresolved: (value) => {
          pending = value;
        },
      },
    });
    const before = await adapter.read();
    const result = await adapter.apply(desired, { expectedFingerprint: before.fingerprint });
    assert.equal(pending, false, 'every write was acknowledged: nothing is left in flight');
    if (drift === 'ordinary' || drift === 'foreign attribute') {
      // Foreign edits do not undo exactly landed customized lines.
      assert.equal(result.status, 'applied');
      return;
    }
    assert.equal(result.reason, 'vector_mismatch');
    if (drift === 'line') {
      // A wrong added line is taken out again before anything else happens.
      assert.deepEqual(required(result.cart).customized, []);
      return;
    }
    const adds = remote.requests.filter((r) => r.url.endsWith('cart/add.js')).length;
    await adapter.apply(desired, { expectedFingerprint: required(result.cart).fingerprint });
    assert.equal(remote.requests.filter((r) => r.url.endsWith('cart/add.js')).length, adds, 'never added twice');
  });
}

test('malformed witness read reconciles the actual effect without redispatch', async () => {
  let malformed = true;
  const remote = provider([ordinary], ({ url, requests }) => {
    if (!malformed || !url.endsWith('cart.js') || !requests.some((r) => r.url.endsWith('cart/add.js')))
      return undefined;
    malformed = false;
    return Response.json({ items: 'not a complete cart' });
  });
  const adapter = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await adapter.read();
  const result = await adapter.apply(desired, { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied');
  assert.equal(required(required(result.cart).customized[0]).properties[LINE], carrier);
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 1);
  assert.equal(remote.requests.filter((r) => r.url.endsWith('cart.js')).length, 4);
});

test('lost add acknowledgement settles the exact full goal after reload without another mutation', async () => {
  let state: CartMutationIntent | null = null,
    flag = false;
  const journal = {
    readUnresolved: () => flag,
    writeUnresolved: (v: boolean) => {
      flag = v;
    },
    readIntent: () => state,
    writeIntent: (v: CartMutationIntent | null) => {
      state = structuredClone(v);
    },
  };
  let lose = true;
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (lose && url.endsWith('cart/add.js')) {
      const added = required(required(body.items)[0]);
      items.push({ key: '42:lost', variant_id: 42, quantity: added.quantity, properties: added.properties });
      lose = false;
      throw new Error('response lost after effect');
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const initial = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: initial.fingerprint });
  assert.equal(result.status, 'applied');
  const writes = remote.requests.filter((r) => r.method === 'POST').length;
  const reloaded = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  assert.equal(
    (await reloaded.apply(desired, { expectedFingerprint: required(result.cart).fingerprint })).status,
    'applied',
  );
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, writes);
  assert.equal(flag, false);
});

test('partial unknown delivery permits explicit observed removal, retains tombstone and rejects late effects or old replay', async () => {
  let state: CartMutationIntent | null = null,
    flag = false,
    late: (() => void) | undefined;
  const journal = {
    readUnresolved: () => flag,
    writeUnresolved: (v: boolean) => {
      flag = v;
    },
    readIntent: () => state,
    writeIntent: (v: CartMutationIntent | null) => {
      state = structuredClone(v);
    },
  };
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js') && !late) {
      late = () =>
        remote.items.push({
          key: '42:late',
          variant_id: 42,
          quantity: required(required(body.items)[0]).quantity,
          properties: required(required(body.items)[0]).properties,
        });
      items.push({
        key: '42:partial',
        variant_id: 42,
        quantity: 1,
        properties: required(required(body.items)[0]).properties,
      });
      throw new Error('unknown partial delivery');
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  assert.equal((await cart.apply(desired, { expectedFingerprint: before.fingerprint })).reason, 'mutation_unresolved');
  const observed = await cart.read();
  const remove = await cart.apply([], { expectedFingerprint: observed.fingerprint, repair: true });
  assert.equal(remove.status, 'applied');
  assert.equal(remove.recovery, 'late_effects_possible');
  assert.equal(required(remove.cart).customized.length, 0);
  assert.equal(required(required(remove.cart).ordinary[0]).quantity, 3);
  assert.equal(required<CartMutationIntent>(state).phase, 'abandoned');
  assert.equal(flag, true);
  assert.ok(!JSON.stringify(state).includes(carrier.slice(0, 236)));
  assert.ok(!JSON.stringify(state).includes('Gift'));
  const count = remote.requests.filter((r) => r.method === 'POST').length;
  const reloaded = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  assert.equal(
    (await reloaded.apply(desired, { expectedFingerprint: required(remove.cart).fingerprint })).reason,
    'mutation_unresolved',
  );
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, count);
  // A late unknown add is visible and cannot be silently retried or hidden by a journal reset.
  required(late)();
  const after = await reloaded.read();
  assert.equal((await reloaded.reconcile()).status, 'review_required');
  assert.equal(
    (
      await reloaded.apply(freshDesired(), {
        expectedFingerprint: after.fingerprint,
      })
    ).reason,
    'mutation_unresolved',
  );
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, count);
});

test('restart can read-reconcile a witnessed complete goal after both acknowledgement and first observation were lost', async () => {
  let state: CartMutationIntent | null = null,
    flag = false,
    failRead = false;
  const journal = {
    readUnresolved: () => flag,
    writeUnresolved: (v: boolean) => {
      flag = v;
    },
    readIntent: () => state,
    writeIntent: (v: CartMutationIntent | null) => {
      state = structuredClone(v);
    },
  };
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js')) {
      const added = required(required(body.items)[0]);
      items.push({ key: '42:lost', variant_id: 42, quantity: added.quantity, properties: added.properties });
      failRead = true;
      throw new Error('lost acknowledgement');
    }
    if (url.endsWith('cart.js') && failRead) {
      failRead = false;
      throw new Error('observation unavailable');
    }
    return undefined;
  });
  const first = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await first.read();
  assert.equal((await first.apply(desired, { expectedFingerprint: before.fingerprint })).reason, 'mutation_unresolved');
  const writes = remote.requests.filter((r) => r.method === 'POST').length;
  const reload = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  assert.equal((await reload.reconcile()).status, 'applied');
  assert.equal(flag, false);
  assert.equal(state, null);
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, writes);
});

test('unchanged before-state is not delivery proof; explicit removal permits fresh review while retaining old uncertainty', async () => {
  let state: CartMutationIntent | null = null,
    flag = false,
    failAdd = true;
  const journal = {
    readUnresolved: () => flag,
    writeUnresolved: (v: boolean) => {
      flag = v;
    },
    readIntent: () => state,
    writeIntent: (v: CartMutationIntent | null) => {
      state = structuredClone(v);
    },
  };
  const remote = provider([ordinary], ({ url }) => {
    if (failAdd && url.endsWith('cart/add.js')) throw new Error('dispatch outcome unknown');
    return undefined;
  });
  const first = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await first.read();
  assert.equal((await first.apply(desired, { expectedFingerprint: before.fingerprint })).reason, 'mutation_unresolved');
  assert.equal((await first.reconcile()).reason, 'mutation_unresolved');
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 1);
  const remove = await first.apply([], { expectedFingerprint: before.fingerprint, repair: true });
  assert.equal(remove.status, 'applied');
  assert.equal(remove.recovery, 'late_effects_possible');
  failAdd = false;
  const applied = await first.apply(freshDesired(), { expectedFingerprint: required(remove.cart).fingerprint });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.recovery, 'late_effects_possible');
  assert.equal(required<CartMutationIntent>(state).phase, 'abandoned');
  assert.equal(required<CartMutationIntent>(state).abandoned.length, 1);
});

test('a foreign quote attribute or currency changing during application prevents success; other attributes do not', async () => {
  for (const changed of ['attributes', 'currency', 'carrier']) {
    const remote = provider(
      [ordinary],
      ({ url, attributes, items, requests }) => {
        if (url.endsWith('cart.js') && requests.some((r) => r.url.endsWith('cart/add.js'))) {
          if (changed === 'attributes') attributes.GiftMessage = 'foreign edit';
          else if (changed === 'carrier') attributes._insignia_quote_v2 = 'foreign-carrier';
          else return Response.json({ items, attributes, currency: 'USD' });
        }
        return undefined;
      },
      { GiftMessage: 'keep' },
    );
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
    const before = await cart.read();
    assert.equal(
      (await cart.apply(desired, { expectedFingerprint: before.fingerprint })).status,
      changed === 'attributes' ? 'applied' : 'review_required',
    );
    assert.equal(
      remote.requests.some((r) => r.body?.attributes !== undefined),
      false,
    );
    assert.equal(required(remote.items[0]).quantity, 3);
  }
});

test('legacy boolean-only uncertainty survives observed removal and restart without permitting new dispatch', async () => {
  for (const initial of [[ordinary], [ordinary, old]]) {
    let unresolved = true;
    let state: CartMutationIntent | null = null;
    const journal = {
      readUnresolved: () => unresolved,
      writeUnresolved: (value: boolean) => {
        unresolved = value;
      },
      readIntent: () => state,
      writeIntent: (value: CartMutationIntent | null) => {
        state = value;
      },
    };
    const remote = provider(initial);
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
    const before = await cart.read();
    const removal = await cart.apply([], { expectedFingerprint: before.fingerprint, repair: true });
    assert.equal(removal.status, 'applied');
    assert.equal(removal.recovery, 'late_effects_possible');
    assert.equal(required<CartMutationIntent>(state).phase, 'abandoned');
    assert.equal(unresolved, true);
    const reloaded = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
    const removed = await reloaded.read();
    const posts = remote.requests.filter((r) => r.method === 'POST').length;
    assert.equal(
      (await reloaded.apply(desired, { expectedFingerprint: removed.fingerprint })).reason,
      'mutation_unresolved',
    );
    assert.equal(remote.requests.filter((r) => r.method === 'POST').length, posts);
    assert.deepEqual(remote.items, [ordinary]);
  }
});

/** An in-memory journal shaped like the sessionStorage one (buyer.ts cartJournal). */
function memoryJournal() {
  const journal = {
    state: null as CartMutationIntent | null,
    flag: false,
    readUnresolved: () => journal.flag,
    writeUnresolved: (value: boolean) => {
      journal.flag = value;
    },
    readIntent: () => journal.state,
    writeIntent: (value: CartMutationIntent | null) => {
      journal.state = structuredClone(value);
    },
  };
  return journal;
}
/** A customized line of the first signed set, already in the buyer's cart. */
const existing = { key: '42:existing', variant_id: 42, quantity: 2, properties: { [LINE]: carrier } };
const posts = (requests: ProviderCall[]) =>
  requests.filter((r) => r.method === 'POST').map((r) => [r.url, r.body] as const);

test('a refused add keeps the existing customized lines and does not block a later apply (#339)', async () => {
  let refuse = true;
  const journal = memoryJournal();
  const remote = provider([ordinary, existing], ({ url }) => {
    // Sold out: the add and the in-place fallback are both refused.
    if (refuse && (url.endsWith('cart/add.js') || url.endsWith('cart/change.js')))
      return Response.json({ status: 422, message: 'Cart Error', description: 'Not enough stock' }, { status: 422 });
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const seven = [{ ...required(freshDesired()[0]), quantity: 7 }];
  const refused = await cart.apply(seven, { expectedFingerprint: before.fingerprint });
  assert.equal(refused.status, 'review_required');
  assert.equal(refused.reason, 'rejected');
  assert.equal(refused.detail, 'Not enough stock');
  assert.deepEqual(remote.items, [ordinary, existing], 'the buyer keeps the lines they already had');
  assert.equal(journal.state, null, 'a definite refusal leaves no pending intent');
  assert.equal(journal.flag, false);
  refuse = false;
  const retried = await cart.apply(seven, { expectedFingerprint: required(refused.cart).fingerprint });
  assert.equal(retried.status, 'applied');
  assert.deepEqual(
    required(retried.cart).customized.map((line) => [line.quantity, line.properties[LINE]]),
    [[7, required(fresh.carriers[0])]],
  );
});

test('an add interrupted by navigation leaves the existing customized lines in place (#339)', async () => {
  const journal = memoryJournal();
  const remote = provider([ordinary, existing], ({ url }) => {
    if (url.endsWith('cart/add.js')) throw new DOMException('The user aborted a request.', 'AbortError');
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved');
  assert.deepEqual(remote.items, [ordinary, existing]);
  assert.deepEqual(
    posts(remote.requests).map(([url]) => url),
    ['/cart/add.js'],
    'nothing is removed before its replacement exists',
  );
  assert.equal(journal.state?.phase, 'pending', 'an unknown outcome stays recorded');
});

test('replacement adds the new set before removing the old one; an unchanged carrier keeps its line', async () => {
  const remote = provider([ordinary, existing]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await cart.read();
  const replaced = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(replaced.status, 'applied');
  assert.deepEqual(posts(remote.requests), [
    ['/cart/add.js', { items: [{ id: '42', quantity: 2, properties: { [LINE]: required(fresh.carriers[0]) } }] }],
    ['/cart/update.js', { updates: { '42:existing': 0 } }],
  ]);
  const line = required(required(replaced.cart).customized[0]);
  remote.requests.length = 0;
  // The same signed line at another quantity: Shopify would merge a second add into the line, so only the
  // quantity changes and the line keeps its key.
  const resized = await cart.apply([{ ...required(freshDesired()[0]), quantity: 5 }], {
    expectedFingerprint: required(replaced.cart).fingerprint,
  });
  assert.equal(resized.status, 'applied');
  assert.deepEqual(posts(remote.requests), [['/cart/update.js', { updates: { [line.key]: 5 } }]]);
  assert.equal(required(required(resized.cart).customized[0]).key, line.key);
});

test('an ordinary edit racing the removal does not undo exactly landed customized lines (#338, N4)', async () => {
  const journal = memoryJournal();
  let raced = false;
  const remote = provider([ordinary, existing], ({ url, items }) => {
    if (url.endsWith('cart/update.js') && !raced) {
      raced = true;
      required(items[0]).quantity = 8; // another tab or the theme drawer edits an ordinary line
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied', 'the customized lines are exactly the accepted ones');
  assert.deepEqual(
    required(result.cart).customized.map((line) => line.properties[LINE]),
    [required(fresh.carriers[0])],
  );
  assert.equal(required(required(result.cart).ordinary[0]).quantity, 8, 'the foreign edit is kept');
  assert.equal(journal.state, null);
  assert.equal(journal.flag, false);
  const later = await cart.apply(desired, { expectedFingerprint: required(result.cart).fingerprint });
  assert.equal(later.status, 'applied');
});

/** Two-line signed sets over variants 42 and 43; each `set` is a separate acceptance. */
const pairSet = (set: number) =>
  lineCarriers(
    [
      { variantId: '42', unitMinor: '3033' },
      { variantId: '43', unitMinor: '3034' },
    ],
    { set },
  ).carriers.map((value) => required(value));
const [a42, a43] = pairSet(4);
const [b42, b43] = pairSet(5);
const line42 = { key: '42:a', variant_id: 42, quantity: 3, properties: { [LINE]: required(a42) } };
const line43 = { key: '43:a', variant_id: 43, quantity: 3, properties: { [LINE]: required(a43) } };
const setB = (q42: number, q43: number): CartBucket[] => [
  { variantId: '42', quantity: q42, properties: { [LINE]: required(b42) } },
  { variantId: '43', quantity: q43, properties: { [LINE]: required(b43) } },
];
/**
 * Shopify's inventory check: add.js and change.js may not raise a variant's cart quantity above its stock.
 * `partial` models an add that keeps the items before the refused one.
 */
function stocked(initial: AjaxItem[], stock: Record<string, number>, { partial = false } = {}) {
  let n = 0;
  const inCart = (items: AjaxItem[], variant: string) =>
    items.filter((item) => String(item.variant_id) === variant).reduce((sum, item) => sum + item.quantity, 0);
  const refuse = (variant: string) =>
    Response.json(
      { status: 422, message: 'Cart Error', description: `Only ${stock[variant]} of variant ${variant} in stock.` },
      { status: 422 },
    );
  return provider(initial, ({ url, body, items }) => {
    if (url.endsWith('cart/add.js')) {
      const pending = [...items];
      for (const item of required(body.items)) {
        const variant = String(item.id);
        if (inCart(pending, variant) + item.quantity > (stock[variant] ?? Infinity)) {
          if (partial) items.splice(0, items.length, ...pending);
          return refuse(variant);
        }
        pending.push({
          key: `${variant}:stock-${n++}`,
          variant_id: Number(variant),
          quantity: item.quantity,
          properties: item.properties,
        });
      }
      items.splice(0, items.length, ...pending);
      return Response.json({ items: pending.slice(items.length - required(body.items).length) });
    }
    if (url.endsWith('cart/change.js')) {
      const line = items.find((item) => item.key === body.id);
      const variant = String(line?.variant_id);
      if (line && inCart(items, variant) - line.quantity + (body.quantity ?? 0) > (stock[variant] ?? Infinity))
        return refuse(variant);
    }
    return undefined;
  });
}
const customizedOf = (items: AjaxItem[]) =>
  items.filter((item) => item.properties[LINE]).map((item) => [item.variant_id, item.quantity, item.properties[LINE]]);

test('a partially refused add removes the lines it did add and settles only back at the starting lines (B1)', async () => {
  const journal = memoryJournal();
  // Variant 43 is sold out; Shopify adds the 42 line of the new set before refusing 43.
  const remote = stocked([ordinary, line42], { '42': 99, '43': 0 }, { partial: true });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 1), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'review_required');
  assert.equal(result.reason, 'rejected');
  assert.equal(result.undone, 'stock', 'the lines Shopify kept were removed again');
  assert.equal(result.detail, undefined, "Shopify's explanation no longer describes the cart");
  assert.deepEqual(customizedOf(remote.items), customizedOf([line42]), 'one signed set, as before the Add');
  assert.equal(journal.state, null);
  assert.equal(journal.flag, false);
});

test('a refused removal after a successful add takes the added lines out again (B1)', async () => {
  const journal = memoryJournal();
  let refusals = 0;
  const remote = provider([ordinary, existing], ({ url, body }) => {
    if (url.endsWith('cart/update.js') && body.updates?.['42:existing'] === 0 && refusals++ === 0)
      return Response.json({ status: 429, message: 'Too many requests' }, { status: 429 });
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'rejected');
  assert.deepEqual(customizedOf(remote.items), customizedOf([existing]));
  assert.equal(journal.state, null);
});

test('a compensation that Shopify refuses is reported, and the cart as it is counts (B1)', async () => {
  const journal = memoryJournal();
  const remote = provider([ordinary, existing], ({ url }) =>
    url.endsWith('cart/update.js') ? Response.json({ status: 429 }, { status: 429 }) : undefined,
  );
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved', 'two sets remain');
  assert.equal(journal.state, null, 'Shopify answered every write');
});

test('a stock refusal falls back once to replacing the old lines in place (B2)', async () => {
  const journal = memoryJournal();
  // Re-signing at the same quantities (the ordinary line is variant 42 too): add-first needs 9 of 42 and
  // 6 of 43, an in-place swap needs only the 6 and 3 already in the cart.
  const remote = stocked([ordinary, line42, line43], { '42': 8, '43': 5 });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    remote.requests.filter((r) => r.method === 'POST').map((r) => r.url),
    ['/cart/add.js', '/cart/change.js', '/cart/change.js'],
  );
  assert.deepEqual(customizedOf(remote.items), [
    [42, 3, b42],
    [43, 3, b43],
  ]);
  assert.equal(required(remote.items[0]).key, ordinary.key, 'lines keep their positions');
  assert.equal(journal.state, null);
});

/**
 * An automatic discount, as on the staging store on 20 December 2026: Shopify's line key includes the line's
 * discount allocation, so a write that changes which lines are discounted gives other lines new keys. Every write
 * here re-keys every customized line. Like Shopify, a write naming a key that is no longer in the cart is applied to
 * a line of the key's variant (the newest one, which Shopify lists first) instead of being refused.
 */
function discounted(initial: AjaxItem[], stock: Record<string, number> = {}) {
  const remote = stocked(initial, stock);
  let generation = 0;
  const resolve = (key: string) => {
    if (remote.items.some((item) => item.key === key)) return key;
    const variant = key.split(':')[0];
    return [...remote.items].reverse().find((item) => String(item.variant_id) === variant)?.key ?? key;
  };
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = requestUrl(input);
    if (init.method !== 'POST') return remote.fetchImpl(input, init);
    const body = JSON.parse(String(init.body));
    if (url.endsWith('cart/update.js') && body.updates)
      body.updates = Object.fromEntries(Object.entries(body.updates).map(([key, value]) => [resolve(key), value]));
    if (url.endsWith('cart/change.js')) body.id = resolve(body.id);
    const response = await remote.fetchImpl(input, { ...init, body: JSON.stringify(body) });
    if (!response.ok) return response;
    generation++;
    for (const item of remote.items)
      if (item.properties[LINE]) item.key = `${item.variant_id}:discount-${generation}-${item.key.split(':')[1]}`;
    return url.endsWith('cart/add.js')
      ? response
      : Response.json({ items: remote.items, attributes: {}, currency: 'EUR' });
  };
  return {
    fetchImpl,
    get items() {
      return remote.items;
    },
  };
}

test('removes the old lines by the keys the witness read shows, not by the keys before the add', async () => {
  const journal = memoryJournal();
  const remote = discounted([ordinary, line42, line43]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), [
    [42, 3, b42],
    [43, 3, b43],
  ]);
  assert.equal(journal.state, null);
  assert.equal(journal.flag, false);
});

test('the stock fallback replaces each old line by its current key', async () => {
  const journal = memoryJournal();
  // Two designs on variant 43, as in the staging cart; add-first needs twice the stock, the in-place swap none.
  const triple = (set: number) =>
    lineCarriers(
      [
        { variantId: '42', unitMinor: '3033' },
        { variantId: '43', unitMinor: '3034' },
        { variantId: '43', unitMinor: '3035' },
      ],
      { set },
    ).carriers.map((value) => required(value));
  const [o42, o43, p43] = triple(6);
  const [n42, n43, m43] = triple(7);
  const remote = discounted(
    [
      ordinary,
      { key: '42:a', variant_id: 42, quantity: 3, properties: { [LINE]: required(o42) } },
      { key: '43:a', variant_id: 43, quantity: 2, properties: { [LINE]: required(o43) } },
      { key: '43:b', variant_id: 43, quantity: 1, properties: { [LINE]: required(p43) } },
    ],
    { '42': 6, '43': 3 },
  );
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(
    [
      { variantId: '42', quantity: 3, properties: { [LINE]: required(n42) } },
      { variantId: '43', quantity: 2, properties: { [LINE]: required(n43) } },
      { variantId: '43', quantity: 1, properties: { [LINE]: required(m43) } },
    ],
    { expectedFingerprint: before.fingerprint },
  );
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), [
    [42, 3, n42],
    [43, 2, n43],
    [43, 1, m43],
  ]);
  assert.equal(journal.state, null);
});

/**
 * One signed line that a discount split into two cart lines with the same variant, plan and properties (Buy X get
 * Y: two paid, one free). Each write must name a different one of them.
 */
const split42 = (properties: Record<string, string>, [first, second] = [2, 1]) => [
  { key: '42:paid', variant_id: 42, quantity: first, properties },
  { key: '42:free', variant_id: 42, quantity: second, properties },
];

test('removing all customized items removes both halves of a split line', async () => {
  const journal = memoryJournal();
  const remote = discounted([ordinary, ...split42({ [LINE]: required(a42) }), line43]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply([], { expectedFingerprint: before.fingerprint, repair: true, removal: true });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), []);
  assert.deepEqual(
    remote.items.map((item) => item.properties),
    [ordinary.properties],
  );
  assert.equal(journal.state, null);
});

test('re-signing removes both halves of a split old line', async () => {
  const journal = memoryJournal();
  const remote = discounted([ordinary, ...split42({ [LINE]: required(a42) }), line43]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), [
    [42, 3, b42],
    [43, 3, b43],
  ]);
  assert.equal(journal.state, null);
});

test('the stock fallback replaces the half of a split line it paired, and removes the other', async () => {
  const journal = memoryJournal();
  // The free half is listed first. Raising it from 1 to 3 would need 8 of 42; raising the paid half from 2 needs 7.
  const [paid, free] = split42({ [LINE]: required(a42) });
  const remote = discounted([ordinary, required(free), required(paid)], { '42': 7 });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply([{ variantId: '42', quantity: 3, properties: { [LINE]: required(b42) } }], {
    expectedFingerprint: before.fingerprint,
  });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), [[42, 3, b42]]);
  assert.equal(journal.state, null);
});

/**
 * An automatic "Buy 2 get 1 free" on variant 42, as on the staging store on 20 December 2026: after every write
 * Shopify splits each signed line of 42 (one variant and properties) into a paid line and a free line, here a third
 * of the units, with new keys; a write that changes the quantity merges and splits it again. Every part keeps the
 * signed line's properties, so the cart holds more lines than the adapter added.
 */
function buyTwoGetOne(initial: AjaxItem[], remote = provider(initial)) {
  let generation = 0;
  const split = () => {
    generation++;
    const items = remote.items;
    const merged: AjaxItem[] = [];
    for (const item of items) {
      const same = merged.find(
        (other) =>
          item.properties[LINE] &&
          other.variant_id === item.variant_id &&
          JSON.stringify(other.properties) === JSON.stringify(item.properties),
      );
      if (same) same.quantity += item.quantity;
      else merged.push({ ...item });
    }
    const next = merged.flatMap((item, index) => {
      const free = item.variant_id === 42 && item.properties[LINE] ? Math.floor(item.quantity / 3) : 0;
      if (!free) return [item];
      return [
        { ...item, key: `42:paid-${generation}-${index}`, quantity: item.quantity - free },
        { ...item, key: `42:free-${generation}-${index}`, quantity: free },
      ];
    });
    items.splice(0, items.length, ...next);
  };
  split();
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const response = await remote.fetchImpl(input, init);
    if (init.method !== 'POST') return response;
    split();
    if (!response.ok) return response;
    return Response.json({ items: remote.items, attributes: {}, currency: 'EUR' });
  };
  return {
    fetchImpl,
    requests: remote.requests,
    get items() {
      return remote.items;
    },
  };
}

test('an added signed line that the discount splits still applies, compared by its summed quantity', async () => {
  const journal = memoryJournal();
  const remote = buyTwoGetOne([ordinary, line43]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), [
    [42, 2, b42],
    [42, 1, b42],
    [43, 3, b43],
  ]);
  assert.equal(journal.state, null);
  assert.equal(journal.flag, false);
});

test('re-signing a split old line onto a new line that is split again applies', async () => {
  const journal = memoryJournal();
  const remote = buyTwoGetOne([ordinary, line42, line43]);
  assert.equal(customizedOf(remote.items).length, 3, 'the old 42 line starts split');
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(6, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(customizedOf(remote.items), [
    [42, 4, b42],
    [42, 2, b42],
    [43, 3, b43],
  ]);
  assert.equal(journal.state, null);
});

test('a split line already at its quantity is left alone, and a resize sets the summed quantity', async () => {
  const journal = memoryJournal();
  const remote = buyTwoGetOne([
    ordinary,
    { ...line42, properties: { [LINE]: required(b42) } },
    { ...line43, properties: { [LINE]: required(b43) } },
  ]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  let before = await cart.read();
  // Reopening the cart's own set: 43 is one line of 3, and 42 is split into 2 + 1, the requested 3 in total.
  const same = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(same.status, 'applied', same.reason);
  assert.equal(remote.requests.filter((r) => r.method === 'POST').length, 0, 'nothing to write');
  for (const [quantity, parts] of [
    [7, [5, 2]],
    [2, [2]],
  ] as const) {
    before = await cart.read();
    const resized = await cart.apply(setB(quantity, 3), { expectedFingerprint: before.fingerprint });
    assert.equal(resized.status, 'applied', `${quantity}: ${resized.reason}`);
    assert.deepEqual(
      customizedOf(remote.items)
        .filter(([variant]) => variant === 42)
        .map(([, q]) => q),
      parts,
      String(quantity),
    );
  }
  assert.equal(journal.state, null);
});

test('a resize of a split line whose update is cut off halfway fails closed', async () => {
  const journal = memoryJournal();
  const remote = buyTwoGetOne([
    ordinary,
    { ...line42, properties: { [LINE]: required(b42) } },
    { ...line43, properties: { [LINE]: required(b43) } },
  ]);
  // The connection drops after Shopify set the paid part to 7 but before it removed the free part.
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    if (init.method === 'POST' && requestUrl(input).endsWith('cart/update.js')) {
      const updates = Object.entries(fetchBody(init).updates ?? {});
      const [key, quantity] = required(updates.find(([, value]) => value > 0));
      const item = required(remote.items.find((candidate) => candidate.key === key));
      item.quantity = quantity;
      throw new TypeError('connection lost after a partial effect');
    }
    return remote.fetchImpl(input, init);
  };
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(7, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.status, 'review_required');
  assert.equal(result.reason, 'mutation_unresolved');
  // 7 + 1 of variant 42 is not the requested 7: never reported as applied.
  assert.deepEqual(
    customizedOf(remote.items)
      .filter(([variant]) => variant === 42)
      .map(([, q]) => q),
    [7, 1],
  );
  assert.equal(journal.flag, true);
});

test('when the in-place replacement is refused too, every swapped line gets its old carrier back (B2)', async () => {
  const journal = memoryJournal();
  // 43 has exactly the 3 in the cart, so raising it to 4 is refused after 42 was already swapped.
  const remote = stocked([ordinary, line42, line43], { '42': 8, '43': 3 });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 4), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'rejected');
  assert.equal(result.detail, 'Only 3 of variant 43 in stock.');
  assert.deepEqual(customizedOf(remote.items), customizedOf([line42, line43]));
  assert.equal(journal.state, null);
  assert.equal(journal.flag, false);
});

/**
 * Shopify's stock answers as measured on the staging test store on 24 December 2026 (stock 49, plain product). A new
 * line is listed first there and last here, so "newer" is later in `items`.
 * - `cart/change.js` gives the line what the newer lines of its variant leave of the stock, and older lines what is left
 *   after that: often nothing, so they leave the cart, plain ones too. It answers 422 when the line itself gets less
 *   than asked, otherwise 200. With nothing left for the line it answers 422 and writes nothing.
 * - A line that left this way stays in the answers with quantity 0, and `cart/update.js` brings it back by its key.
 * - Any other key that is not in the cart (its line got other properties, or was removed) lands on the newest line.
 * - `cart/update.js` does not look at the stock.
 * - `cart/add.js` above the stock answers 422 and keeps what is left. It leaves other lines alone.
 * - A line changed to the properties of another line joins it, and their quantities add up.
 */
function clamping(initial: AjaxItem[], stock: Record<string, number>) {
  let gone: { item: AjaxItem; before: AjaxItem[] }[] = [];
  /** Shopify's key follows from the variant and the properties: a line that gets its old ones back has its old key. */
  const keyOf = (item: Pick<AjaxItem, 'variant_id' | 'properties'>) =>
    `${item.variant_id}:${createHash('sha256').update(JSON.stringify(item.properties)).digest('hex')}`;
  const start = initial.map((item) => ({ ...item, key: keyOf(item) }));
  for (const [index, item] of start.entries())
    if (start.findIndex((other) => other.key === item.key) !== index) item.key += `-${index}`;
  return provider(start, ({ url, body, items }) => {
    const ofVariant = (variant: unknown) => items.filter((item) => String(item.variant_id) === String(variant));
    const sum = (list: AjaxItem[]) => list.reduce((total, item) => total + item.quantity, 0);
    const take = (item: AjaxItem) => items.splice(items.indexOf(item), 1);
    const answer = (added?: number) => {
      if (added === undefined)
        return Response.json({
          items: [...items, ...gone.map(({ item }) => ({ ...item, quantity: 0 }))],
          attributes: {},
          currency: 'EUR',
        });
      const description =
        added > 0
          ? `Only ${added} items were added to your cart due to availability.`
          : 'The maximum quantity of this item is already in your cart.';
      return Response.json({ status: 422, message: description, description }, { status: 422 });
    };
    /** Puts a line that left back in its old place. */
    const back = (key: string) => {
      const left = gone.find(({ item }) => item.key === key);
      if (!left) return undefined;
      gone = gone.filter((other) => other !== left);
      items.splice(Math.max(-1, ...left.before.map((item) => items.indexOf(item))) + 1, 0, left.item);
      return left.item;
    };
    /** The line a write names by `key`. */
    const named = (key: string) => {
      const found = items.find((item) => item.key === key);
      if (found) return found;
      return back(key) ?? ofVariant(key.split(':')[0]).at(-1);
    };
    if (url.endsWith('cart/add.js')) {
      for (const { id, quantity, properties } of required(body.items)) {
        const kept = Math.min(quantity, Math.max(0, (stock[String(id)] ?? Infinity) - sum(ofVariant(id))));
        const line = { variant_id: Number(id), quantity: kept, properties: { ...properties } };
        const key = keyOf(line);
        const twin = items.find((item) => item.key === key);
        const left = kept && !twin ? back(key) : undefined;
        if (twin) twin.quantity += kept;
        else if (left) left.quantity = kept;
        else if (kept) items.push({ ...line, key });
        if (kept < quantity) return answer(kept);
      }
      return answer();
    }
    if (url.endsWith('cart/update.js') && body.updates) {
      for (const [key, quantity] of Object.entries(body.updates)) {
        const line = named(key);
        if (!line) continue;
        line.quantity = quantity;
        if (!quantity) take(line);
      }
      return answer();
    }
    if (url.endsWith('cart/change.js')) {
      const line = required(named(required(body.id)));
      const before = line.quantity;
      const asked = required(body.quantity);
      const lines = ofVariant(line.variant_id);
      const at = lines.indexOf(line);
      let left = (stock[String(line.variant_id)] ?? Infinity) - sum(lines.slice(at + 1));
      if (left <= 0) return answer(0);
      const kept = Math.min(asked, left);
      left -= kept;
      Object.assign(line, { quantity: kept, properties: { ...body.properties } });
      line.key = keyOf(line);
      for (const older of lines.slice(0, at).reverse()) {
        const fits = Math.min(older.quantity, left);
        left -= fits;
        if (fits) older.quantity = fits;
        else {
          const before = items.slice(0, items.indexOf(older));
          gone.push(...take(older).map((item) => ({ item, before })));
        }
      }
      const twin = items.find((item) => item !== line && item.key.split('-')[0] === line.key);
      if (twin) {
        twin.quantity += line.quantity;
        take(line);
      }
      return kept < asked ? answer(kept - before) : answer();
    }
    return undefined;
  });
}
const only42 = (quantity: number): CartBucket[] => [
  { variantId: '42', quantity, properties: { [LINE]: required(b42) } },
];

test('a 422 on an in-place replacement that Shopify still wrote is undone: the old carrier, quantity and label return', async () => {
  for (const [name, start, next] of [
    ['one line', [line42], only42(900)],
    ['the first of two replaced, the second refused', [line42, line43], setB(2, 900)],
    ['both refused', [line42, line43], setB(900, 900)],
    ['a design that was not in the cart beside it', [line43], setB(900, 900)],
  ] as const) {
    const journal = memoryJournal();
    const initial = [ordinary, ...start.map((line) => withLabel(line, `Old: ${line.variant_id}`))];
    const remote = clamping(initial, { '42': 49, '43': 49 });
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
    const before = await cart.read();
    const result = await cart.apply(
      next.map((bucket) => withLabel(bucket, `New: ${bucket.variantId}`)),
      { expectedFingerprint: before.fingerprint },
    );
    assert.equal(result.reason, 'rejected', name);
    assert.equal(result.refusal, 422, name);
    assert.equal(result.undone, 'stock', `${name}: our own stock message, not "Only 46 items were added"`);
    assert.equal(result.detail, undefined, name);
    assert.deepEqual(customizedOf(remote.items), customizedOf([...start]), name);
    assert.deepEqual(labelsOf(remote.items), labelsOf(initial), name);
    assert.equal(journal.state, null, name);
    assert.equal(journal.flag, false, name);
  }
});

test('a cart above the stock gets its old quantity back, although Shopify clamps the undo as well', async () => {
  const journal = memoryJournal();
  // The stock dropped to 2 after the buyer added 3: every change.js on the line answers 422 and leaves 2.
  const remote = clamping([line42, line43], { '42': 2, '43': 49 });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 2), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'rejected');
  assert.equal(result.undone, 'stock');
  assert.deepEqual(customizedOf(remote.items), customizedOf([line42, line43]));
  assert.equal(journal.state, null);
});

test('replaced lines that a discount splits are put back whole', async () => {
  for (const [name, q42, q43] of [
    ['the split line is refused', 900, 3],
    ['the split line is replaced, then the other is refused', 6, 900],
  ] as const) {
    const journal = memoryJournal();
    const start = [ordinary, { ...line42, quantity: 7 }, line43];
    const remote = buyTwoGetOne(start, clamping(start, { '42': 13, '43': 5 }));
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
    const before = await cart.read();
    const result = await cart.apply(setB(q42, q43), { expectedFingerprint: before.fingerprint });
    assert.equal(result.reason, 'rejected', name);
    assert.equal(result.undone, 'stock', name);
    assert.deepEqual(
      customizedOf(remote.items),
      [
        [42, 5, a42],
        [42, 2, a42],
        [43, 3, a43],
      ],
      name,
    );
    assert.equal(journal.state, null, name);
  }
});

const LABEL = '_customized_label';
const withLabel = <T extends { properties: Record<string, unknown> }>(line: T, label: string) => ({
  ...line,
  properties: { ...line.properties, [LABEL]: label },
});
const labelsOf = (items: AjaxItem[]) => items.map((item) => item.properties[LABEL]);

/** What a buyer sees of a cart: per variant and properties (with the label) the whole quantity, however it is split. */
function contents(items: readonly AjaxItem[]) {
  const seen = new Map<string, number>();
  for (const item of items) {
    const line = `${item.variant_id} ${JSON.stringify(item.properties)}`;
    seen.set(line, (seen.get(line) ?? 0) + item.quantity);
  }
  return Object.fromEntries([...seen].sort());
}
const PLAIN = ['none', 'older', 'newer'] as const;
/** The stock beside what the cart holds of each variant. */
const STOCK = ['plenty', 'exactly what is in the cart', 'one more', 'less than in the cart'] as const;
const CHANGE = ['far above the stock', 'exactly the stock', 'one more', 'a new design far above the stock'] as const;

test('whatever Shopify does with a refused write, the cart is as it was and the next Add works', async (t) => {
  const outcomes = new Map<string, number>();
  for (const variants of [1, 2, 3]) {
    // Each design is on one of up to three variants, in turn.
    const variantOf = (index: number) => 42 + (index % variants);
    const [oldSet, newSet, nextSet] = [20, 21, 22].map(
      (set) =>
        lineCarriers(
          [0, 1, 2, 3].map((index) => ({ variantId: String(variantOf(index)), unitMinor: String(3000 + index) })),
          { set },
        ).carriers,
    ) as [string[], string[], string[]];
    for (const designs of [1, 2, 3].filter((count) => count + 1 >= variants))
      for (const plain of PLAIN)
        for (const discount of [false, true])
          for (const stocked of STOCK)
            for (const change of CHANGE)
              for (let edited = 0; edited < (change === 'a new design far above the stock' ? 1 : designs); edited++) {
                const name = JSON.stringify({ designs, variants, plain, discount, stocked, change, edited });
                const quantityOf = (index: number) => 1 + ((index * 2 + edited) % 4);
                const customized = Array.from({ length: designs }, (_, index) => ({
                  key: `start-${index}`,
                  variant_id: variantOf(index),
                  quantity: quantityOf(index),
                  properties: { [LINE]: required(oldSet[index]), [LABEL]: `Design ${index}` },
                }));
                const beside = { key: 'plain', variant_id: 42, quantity: 3, properties: {} };
                const initial = [
                  ...(plain === 'older' ? [beside] : []),
                  ...customized,
                  ...(plain === 'newer' ? [beside] : []),
                ];
                const held = (variant: number) =>
                  initial
                    .filter((item) => item.variant_id === variant)
                    .reduce((total, item) => total + item.quantity, 0);
                const stock = Object.fromEntries(
                  [42, 43, 44].map((variant) => [
                    String(variant),
                    { plenty: 49, 'exactly what is in the cart': held(variant), 'one more': held(variant) + 1 }[
                      stocked as string
                    ] ?? Math.max(1, held(variant) - 1),
                  ]),
                );
                const isNew = change === 'a new design far above the stock';
                const wanted = (carriers: readonly string[], quantity?: number): CartBucket[] =>
                  Array.from({ length: designs + (isNew ? 1 : 0) }, (_, index) => ({
                    variantId: String(variantOf(index)),
                    quantity: index === (isNew ? designs : edited) ? (quantity ?? 1) : quantityOf(index),
                    properties: { [LINE]: required(carriers[index]), [LABEL]: `Design ${index}, new` },
                  }));
                const available = required(stock[String(variantOf(edited))]);
                const raised = {
                  'exactly the stock': available,
                  'one more': quantityOf(edited) + 1,
                }[change as string];
                const model = clamping(initial, stock);
                const remote = discount ? buyTwoGetOne(initial, model) : model;
                const journal = memoryJournal();
                const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
                const start = contents(remote.items);
                const result = await cart.apply(wanted(newSet, raised ?? 900), {
                  expectedFingerprint: (await cart.read()).fingerprint,
                });
                const now = contents(remote.items);
                assert.equal(journal.state, null, `${name}: nothing is left open (${result.reason})`);
                const expected = (buckets: CartBucket[]) =>
                  contents([
                    ...(plain === 'none' ? [] : [beside]),
                    ...buckets.map((bucket) => ({ ...bucket, key: '', variant_id: Number(bucket.variantId) })),
                  ]);
                if (result.status === 'applied') {
                  assert.deepEqual(now, expected(wanted(newSet, raised ?? 900)), name);
                  outcomes.set('applied', (outcomes.get('applied') ?? 0) + 1);
                  continue;
                }
                assert.equal(result.reason, 'rejected', name);
                assert.equal(result.refusal, 422, name);
                assert.deepEqual(now, start, name);
                assert.ok(result.undone === 'stock' || result.detail, `${name}: says that it is the stock`);
                outcomes.set('refused', (outcomes.get('refused') ?? 0) + 1);
                // The next Add, with a number that fits. Replacing a line that a discount split needs some spare stock.
                for (const variant of [42, 43, 44])
                  stock[String(variant)] = held(variant) * (discount ? 2 : 1) + (isNew ? 1 : 0);
                const next = wanted(nextSet, isNew ? 1 : quantityOf(edited));
                const again = await cart.apply(next, { expectedFingerprint: required(result.cart).fingerprint });
                assert.equal(again.status, 'applied', `${name}: the next Add (${again.reason})`);
                assert.deepEqual(contents(remote.items), expected(next), name);
              }
  }
  t.diagnostic(JSON.stringify(Object.fromEntries(outcomes)));
  assert.ok((outcomes.get('refused') ?? 0) > 1000 && (outcomes.get('applied') ?? 0) > 100);
});

/** What Shopify can answer while it does not answer: its connection check, in three forms, and a lost connection. */
const checkPage = (status: number) =>
  new Response('<!doctype html><title>Just a moment…</title>', { status, headers: { 'Content-Type': 'text/html' } });
const BLOCKED = {
  '429 page': () => checkPage(429),
  '403 page': () => checkPage(403),
  '200 page': () => checkPage(200),
  'no connection': () => {
    throw new TypeError('Failed to fetch');
  },
};

test('wherever Shopify stops answering, the buyer goes on with the cart as it is once every write was answered', async (t) => {
  const outcomes = new Map<string, number>();
  const count = (outcome: string) => outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  for (const [kind, blocked] of Object.entries(BLOCKED))
    // Every cut: Shopify answers this many requests of the application, and then none.
    for (const landed of kind === 'no connection' ? [false, true] : [false])
      for (const designs of [1, 2])
        for (const plain of PLAIN)
          for (const raised of [900, 49, 2])
            for (let answered = 1; ; answered++) {
              const name = JSON.stringify({ kind, landed, designs, plain, raised, answered });
              const [oldSet, newSet, nextSet] = [30, 31, 32].map(
                (set) =>
                  lineCarriers(
                    Array.from({ length: designs }, (_, index) => ({
                      variantId: '42',
                      unitMinor: String(3000 + index),
                    })),
                    { set },
                  ).carriers,
              ) as [string[], string[], string[]];
              const beside = { key: 'plain', variant_id: 42, quantity: 3, properties: {} };
              const wanted = (carriers: string[], quantity: number): CartBucket[] =>
                carriers.map((line, index) => ({
                  variantId: '42',
                  quantity: index ? 1 + index : quantity,
                  properties: { [LINE]: line, [LABEL]: `Design ${index}` },
                }));
              const customized = wanted(oldSet, 1).map((bucket, index) => ({
                key: `start-${index}`,
                variant_id: 42,
                quantity: bucket.quantity,
                properties: bucket.properties,
              }));
              const remote = clamping(
                [...(plain === 'older' ? [beside] : []), ...customized, ...(plain === 'newer' ? [beside] : [])],
                { '42': 49 },
              );
              const journal = memoryJournal();
              let requests = -1; // the read before the application
              let open = true;
              let lostWrite = false;
              const fetchImpl: typeof fetch = async (input, init) => {
                requests++;
                if (open || requests <= answered) return remote.fetchImpl(input, init);
                lostWrite ||= init?.method === 'POST';
                // The write that lost its connection may have reached Shopify all the same.
                if (landed && requests === answered + 1) await remote.fetchImpl(input, init);
                return blocked();
              };
              const cart = createAjaxCartAdapter({ root: '/', fetchImpl, journal, ...fakeWaits() });
              const before = await cart.read();
              open = false;
              const result = await cart.apply(wanted(newSet, raised), { expectedFingerprint: before.fingerprint });
              const cut = requests > answered;
              open = true;
              if (!cut) break;
              // A refusal, also with a page, is an answer. Without an answer the write may still land.
              if (kind === '429 page' || kind === '403 page') assert.equal(journal.state, null, name);
              else if (lostWrite && result.status !== 'applied') assert.equal(journal.state?.phase, 'pending', name);
              // Every line is as it was signed, beside its own label: nothing has another design's price.
              const signed = new Set(
                [...wanted(oldSet, 1), ...wanted(newSet, 1)].map((b) => JSON.stringify(b.properties)),
              );
              for (const { properties } of remote.items)
                assert.ok(!properties[LINE] || signed.has(JSON.stringify(properties)), `${name}: a known line`);
              const now = await cart.read();
              if (journal.state?.phase === 'pending') {
                count('open');
                const next = await cart.apply(wanted(nextSet, 2), { expectedFingerprint: now.fingerprint });
                if (next.status === 'applied') continue;
                const repaired = await cart.apply([], { expectedFingerprint: now.fingerprint, repair: true });
                assert.equal(repaired.status, 'applied', name);
                continue;
              }
              count(result.reason ?? 'applied');
              const plainNow = now.ordinary.reduce((sum, line) => sum + line.quantity, 0);
              const next = await cart.apply(wanted(nextSet, 2), { expectedFingerprint: now.fingerprint });
              assert.equal(next.status, 'applied', `${name}: the next Add (${next.reason})`);
              // One signed set, whatever was left of the two before it.
              assert.deepEqual(
                contents(remote.items),
                contents([
                  ...(plainNow ? [{ ...beside, quantity: plainNow }] : []),
                  ...wanted(nextSet, 2).map((bucket) => ({ ...bucket, key: '', variant_id: 42 })),
                ]),
                name,
              );
            }
  t.diagnostic(JSON.stringify(Object.fromEntries(outcomes)));
  assert.ok((outcomes.get('mutation_unresolved') ?? 0) > 200 && (outcomes.get('open') ?? 0) > 50);
});

test('an intent that an older theme file left open for a refused write is retired by an explicit repair', async () => {
  const journal = memoryJournal();
  const digest = 'a'.repeat(64);
  journal.writeIntent?.({
    version: 2,
    phase: 'pending',
    before: digest,
    goal: 'b'.repeat(64),
    quote: 'c'.repeat(64),
    abandoned: [],
  });
  journal.writeUnresolved(true);
  const remote = provider([ordinary, existing]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const { fingerprint } = await cart.read();
  const blocked = await cart.apply(only42(3), { expectedFingerprint: fingerprint });
  assert.equal(blocked.reason, 'mutation_unresolved');
  assert.equal((await cart.apply([], { expectedFingerprint: fingerprint, repair: true })).status, 'applied');
  const next = await cart.apply(only42(3), { expectedFingerprint: (await cart.read()).fingerprint });
  assert.equal(next.status, 'applied');
});

test('a readable label is written beside the carrier and never compared, reported or part of the cart fingerprint', async () => {
  const remote = provider([ordinary]);
  // Another app, or Shopify itself, changes the text while the line lands.
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const answer = await remote.fetchImpl(input, init);
    for (const item of remote.items)
      if (item.properties[LABEL]) item.properties = { ...item.properties, [LABEL]: 'Changed: text' };
    return answer;
  };
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl });
  const before = await cart.read();
  const result = await cart.apply([withLabel(required(desired[0]), 'Customized: Front')], {
    expectedFingerprint: before.fingerprint,
  });
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    required(remote.requests.find((r) => r.url.endsWith('cart/add.js'))).body?.items?.map((item) => item.properties),
    [{ [LINE]: carrier, [LABEL]: 'Customized: Front' }],
  );
  const line = required(required(result.cart).customized[0]);
  assert.deepEqual(line.properties, { [LINE]: carrier }, 'the server and every comparison get the signed line only');
  assert.equal(required(result.cart).shown.get(line.key)?.label, 'Changed: text');
  const fingerprint = (await cart.read()).fingerprint;
  for (const odd of [undefined, null, 7, 'x'.repeat(5000)]) {
    for (const item of remote.items) if (item.properties[LINE]) Object.assign(item.properties, { [LABEL]: odd });
    const read = await cart.read();
    assert.equal(read.fingerprint, fingerprint, String(odd).slice(0, 10));
    assert.equal(read.shown.get(line.key)?.label, undefined);
  }
});

test('a label on a line without a carrier leaves it an ordinary line', async () => {
  const cart = createAjaxCartAdapter({
    root: '/',
    fetchImpl: provider([withLabel(ordinary, 'Customized: Front')]).fetchImpl,
  });
  const read = await cart.read();
  assert.deepEqual([read.customized.length, read.ordinary.length], [0, 1]);
});

test('lines replaced in place get the new label, and the old one back with their old carrier', async () => {
  for (const [stock, labels] of [
    [5, ['New: 42', 'New: 43']],
    [3, ['Old: 42', undefined]],
  ] as const) {
    const remote = stocked([ordinary, withLabel(line42, 'Old: 42'), line43], { '42': 8, '43': stock });
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal: memoryJournal() });
    const before = await cart.read();
    const next = setB(3, 4).map((bucket) => withLabel(bucket, `New: ${bucket.variantId}`));
    const result = await cart.apply(next, { expectedFingerprint: before.fingerprint });
    assert.equal(result.status, stock === 5 ? 'applied' : 'review_required');
    assert.deepEqual(labelsOf(remote.items), [undefined, ...labels]);
  }
});

test('compensation never removes a swapped line it could not give its old carrier back (B3)', async () => {
  const journal = memoryJournal();
  let changes = 0;
  let removedByBuyer = false;
  const remote = provider([line42, line43], ({ url, items }) => {
    if (url.endsWith('cart/add.js'))
      return Response.json({ status: 422, description: 'Not enough stock' }, { status: 422 });
    if (url.endsWith('cart/change.js')) changes++;
    if (url.endsWith('/cart.js') && changes === 2 && !removedByBuyer) {
      // Both lines were swapped; the buyer removes the 43 line in another tab before the witness read.
      removedByBuyer = true;
      items.splice(
        items.findIndex((item) => item.variant_id === 43),
        1,
      );
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved');
  assert.deepEqual(
    remote.items.filter((item) => item.variant_id === 42).map((item) => item.quantity),
    [3],
    'the 42 line is never removed',
  );
  assert.equal(journal.state, null);
});

test('a plain line that cannot be brought back is never reported as an unchanged cart', async () => {
  const journal = memoryJournal();
  const plain = { key: 'plain', variant_id: 42, quantity: 3, properties: {} };
  const model = clamping([plain, line42], { '42': 49 });
  // Once the plain line has left, Shopify ignores its key and refuses every add.
  let left = false;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = requestUrl(input);
    if (left && url.endsWith('cart/add.js')) return Response.json({ status: 422 }, { status: 422 });
    if (left && url.endsWith('cart/update.js')) return Response.json({ items: model.items, currency: 'EUR' });
    const response = await model.fetchImpl(input, init);
    left ||= !model.items.some((item) => !item.properties[LINE]);
    return response;
  };
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl, journal });
  const result = await cart.apply(only42(900), { expectedFingerprint: (await cart.read()).fingerprint });
  assert.equal(result.reason, 'mutation_unresolved');
  assert.deepEqual(customizedOf(model.items), customizedOf([line42]), 'the customized line is back');
});

test('the stock fallback pairs the largest old line first (NB2)', async () => {
  const small = { key: '42:small', variant_id: 42, quantity: 1, properties: { [LINE]: required(signed.carriers[0]) } };
  const large = { key: '42:large', variant_id: 42, quantity: 5, properties: { [LINE]: required(signed.carriers[1]) } };
  // Net 6 → 6 at stock 7: swapping the 1-line up to 6 would need 11; swapping the 5-line needs 7.
  const remote = stocked([small, large], { '42': 7 });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await cart.read();
  const result = await cart.apply([{ variantId: '42', quantity: 6, properties: { [LINE]: required(b42) } }], {
    expectedFingerprint: before.fingerprint,
  });
  assert.equal(result.status, 'applied');
  assert.deepEqual(customizedOf(remote.items), [[42, 6, b42]]);
});

test('an old line that survives an acknowledged removal is reported, and the next Add works (NB1)', async () => {
  const journal = memoryJournal();
  let keeps = true;
  const remote = provider([ordinary, existing], ({ url, body }) => {
    // Shopify answers 200 but keeps the old line.
    if (keeps && url.endsWith('cart/update.js') && body.updates) delete body.updates['42:existing'];
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved', 'two signed sets remain visible');
  assert.equal(journal.state, null, 'Shopify answered every write');
  keeps = false;
  const next = await cart.apply(only42(3), { expectedFingerprint: required(result.cart).fingerprint });
  assert.equal(next.status, 'applied');
  assert.deepEqual(customizedOf(remote.items), [[42, 3, b42]]);
});

test('a refusal reports its status; its explanation loses control and format characters (NB3, NB4)', async () => {
  const remote = provider([ordinary], ({ url }) =>
    url.endsWith('cart/add.js')
      ? Response.json({ status: 429, description: 'Too\u202e many\u200b requests.\u0007' }, { status: 429 })
      : undefined,
  );
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'rejected');
  assert.equal(result.refusal, 429);
  assert.equal(result.detail, 'Too many requests.');
});

test('an oversized refusal body is not read beyond the response cap (NB4)', async () => {
  const remote = provider([ordinary], ({ url }) =>
    url.endsWith('cart/add.js')
      ? Response.json({ status: 422, description: 'x'.repeat(2 * 1048576) }, { status: 422 })
      : undefined,
  );
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl });
  const before = await cart.read();
  const result = await cart.apply(desired, { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'rejected');
  assert.equal(result.refusal, 422);
  assert.equal(result.detail, undefined);
});

/** Owner decision 12 Nov 2026 (#371 item 1): when an abandoned-set tombstone may be cleared or expires. */
const DAY = 86_400_000;
const setDigest = (value: string) => createHash('sha256').update(value).digest('hex');
/** The tombstone a tab keeps for a signed set: the digest of its shared v3 prefix. */
const tombstoneOf = (lineCarrier: string) => setDigest(lineCarrier.slice(0, 236));
/** The identity-free tombstone an earlier tab wrote for a legacy boolean-only uncertainty. */
const LEGACY_TOMBSTONE = setDigest('');
/** A journal entry as tabs wrote it before tombstones carried a date (format version 1). */
function undatedJournal(tombstones: string[]) {
  const journal = memoryJournal();
  journal.flag = true;
  journal.state = {
    version: 1,
    phase: 'abandoned',
    before: required(tombstones[0]),
    goal: required(tombstones[0]),
    quote: required(tombstones[0]),
    abandoned: tombstones,
  } as unknown as CartMutationIntent;
  return journal;
}
const otherSets = [3, 4, 5, 6].map((set) =>
  required(lineCarriers([{ variantId: '42', unitMinor: '3033' }], { set }).carriers[0]),
);

test('four tombstones then a successful repair: a later Add works (#371)', async () => {
  const journal = undatedJournal(otherSets.map(tombstoneOf));
  const remote = provider([ordinary, existing]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint })).reason,
    'mutation_unresolved',
    'the full journal refuses a new set until an explicit repair',
  );
  const repair = await cart.apply([], { expectedFingerprint: before.fingerprint, repair: true });
  assert.equal(repair.status, 'applied');
  assert.equal(required(repair.cart).customized.length, 0);
  assert.equal(journal.state, null, 'every tombstone written before the repair, with no line in the cart, is cleared');
  assert.equal(journal.flag, false);
  const added = await cart.apply(freshDesired(), { expectedFingerprint: required(repair.cart).fingerprint });
  assert.equal(added.status, 'applied');
});

test('a repair whose own outcome is unknown clears no tombstone; the next successful one does (#371)', async () => {
  let interrupt = true;
  const journal = undatedJournal(otherSets.map(tombstoneOf));
  const remote = provider([ordinary, existing], ({ url }) => {
    if (interrupt && url.endsWith('cart/update.js')) throw new Error('network');
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  assert.equal(
    (await cart.apply([], { expectedFingerprint: before.fingerprint, repair: true })).reason,
    'mutation_unresolved',
  );
  assert.equal(journal.state?.phase, 'pending');
  assert.equal(journal.state?.abandoned.length, 4, 'an unresolved repair keeps every tombstone');
  interrupt = false;
  const observed = await cart.read();
  const repair = await cart.apply([], { expectedFingerprint: observed.fingerprint, repair: true });
  assert.equal(repair.status, 'applied');
  assert.equal(journal.state, null);
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: required(repair.cart).fingerprint })).status,
    'applied',
  );
});

test('a legacy tombstone then a successful repair: a later Add works (#371)', async () => {
  const journal = undatedJournal([LEGACY_TOMBSTONE]);
  const remote = provider([ordinary]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
  const before = await cart.read();
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint })).reason,
    'mutation_unresolved',
  );
  const repair = await cart.apply([], { expectedFingerprint: before.fingerprint, repair: true });
  assert.equal(repair.status, 'applied');
  assert.equal(journal.state, null, 'the repair observed no customized line at all');
  assert.equal(journal.flag, false);
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: required(repair.cart).fingerprint })).status,
    'applied',
  );
});

test('a tombstone is kept while its set has a line in the cart, even past its lifetime (#371)', async () => {
  let now = Date.UTC(2026, 10, 12);
  const late = { key: '42:late', variant_id: 42, quantity: 1, properties: { [LINE]: required(otherSets[0]) } };
  const journal = undatedJournal([tombstoneOf(required(otherSets[0]))]);
  const remote = provider([ordinary, late]);
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, now: () => now });
  const before = await cart.read();
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint })).reason,
    'mutation_unresolved',
  );
  now += 4 * DAY;
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint })).reason,
    'mutation_unresolved',
    'the set is still in the cart',
  );
  assert.deepEqual(
    journal.state?.abandoned.map((entry) => entry.set),
    [tombstoneOf(required(otherSets[0]))],
  );
  // A repair that sees the late set land again is not a success, so the tombstone stays.
  const relanding = provider([ordinary, late], ({ url, items }) => {
    if (url.endsWith('cart/update.js')) {
      items.length = 0;
      items.push(ordinary, late);
      return Response.json({ items, attributes: {}, currency: 'EUR' });
    }
    return undefined;
  });
  const racing = createAjaxCartAdapter({ root: '/', fetchImpl: relanding.fetchImpl, journal, now: () => now });
  const raced = await racing.apply([], { expectedFingerprint: before.fingerprint, repair: true });
  assert.notEqual(raced.status, 'applied');
  assert.ok(journal.state?.abandoned.some((entry) => entry.set === tombstoneOf(required(otherSets[0]))));
});

test('a tombstone expires three days after it was written; an undated one counts from its first read (#371)', async () => {
  // A full journal and the legacy tombstone each refuse every new set while they live.
  for (const tombstones of [otherSets.map(tombstoneOf), [LEGACY_TOMBSTONE]]) {
    let now = Date.UTC(2026, 10, 12, 9);
    const journal = undatedJournal(tombstones);
    const remote = provider([ordinary]);
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, now: () => now });
    const before = await cart.read();
    assert.equal(
      (await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint })).reason,
      'mutation_unresolved',
    );
    assert.deepEqual(
      journal.state?.abandoned,
      tombstones.map((set) => ({ set, at: now })),
      'the first read dates each entry',
    );
    now += 3 * DAY - 1;
    assert.equal(
      (await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint })).reason,
      'mutation_unresolved',
    );
    now += 1;
    const added = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
    assert.equal(added.status, 'applied');
    assert.equal(journal.state, null);
  }
});

test('a late add of a tombstoned set within its lifetime is still refused (#371)', async () => {
  let now = Date.UTC(2026, 10, 12);
  let late: (() => void) | undefined;
  const journal = memoryJournal();
  const remote = provider([ordinary], ({ url, body }) => {
    if (url.endsWith('cart/add.js') && !late) {
      const line = required(required(body.items)[0]);
      late = () =>
        remote.items.push({ key: '42:late', variant_id: 42, quantity: line.quantity, properties: line.properties });
      throw new Error('unknown delivery');
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, now: () => now });
  const before = await cart.read();
  assert.equal((await cart.apply(desired, { expectedFingerprint: before.fingerprint })).reason, 'mutation_unresolved');
  const repair = await cart.apply([], { expectedFingerprint: before.fingerprint, repair: true });
  assert.equal(repair.status, 'applied');
  assert.deepEqual(journal.state?.abandoned, [{ set: tombstoneOf(carrier), at: now }], 'the repair keeps its own');
  now += 2 * DAY;
  assert.equal(
    (await cart.apply(desired, { expectedFingerprint: before.fingerprint })).reason,
    'mutation_unresolved',
    'the abandoned set itself is never applied again',
  );
  required(late)();
  const landed = await cart.read();
  assert.equal(
    (await cart.apply(freshDesired(), { expectedFingerprint: landed.fingerprint })).reason,
    'mutation_unresolved',
    'a late carrier of the abandoned set is refused',
  );
  assert.deepEqual(
    journal.state?.abandoned.map((entry) => entry.set),
    [tombstoneOf(carrier)],
  );
});

test('an explicit removal clears earlier tombstones; an ordinary Add does not (#371)', async () => {
  const tombstone = tombstoneOf(required(otherSets[0]));
  for (const removal of [false, true]) {
    const journal = undatedJournal([tombstone]);
    const remote = provider([ordinary, existing]);
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal });
    const before = await cart.read();
    const applied = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint, removal });
    assert.equal(applied.status, 'applied');
    assert.deepEqual(journal.state?.abandoned.map((entry) => entry.set) ?? [], removal ? [] : [tombstone]);
  }
});

/** Shopify's bot check answers a storefront request with an HTML page, not JSON. */
const botCheck = () =>
  new Response('<!doctype html><title>Verifying your connection…</title>', {
    status: 429,
    headers: { 'Content-Type': 'text/html' },
  });
const soldOut = () =>
  Response.json(
    { status: 422, message: "The product 'Shirt - S' is already sold out.", description: 'Already sold out.' },
    { status: 422 },
  );

/** No real waiting: records each retry pause and advances a fake clock by it. */
function fakeWaits() {
  const clock = { now: 1_000_000, waits: [] as number[] };
  return {
    clock,
    now: () => clock.now,
    wait: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      clock.waits.push(ms);
      clock.now += ms;
    },
  };
}
const twoLines = (): CartBucket[] =>
  signed.carriers.map((value) => ({ variantId: '42', quantity: 1, properties: { [LINE]: value } }));

test('a sold-out add whose witness read meets a transient bot check is still a definite stock refusal', async () => {
  const journal = memoryJournal();
  let refuse = true;
  let checks = 0;
  const remote = provider([ordinary], ({ url, requests }) => {
    if (url.endsWith('cart/add.js') && refuse) return soldOut();
    // Right after the refused add, Shopify answers the next two cart reads with its HTML bot check.
    const afterAdd = requests.some((r) => r.url.endsWith('cart/add.js'));
    if (url.endsWith('cart.js') && afterAdd && refuse && checks < 2) {
      checks++;
      return botCheck();
    }
    return undefined;
  });
  const timers = fakeWaits();
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...timers });
  const before = await cart.read();
  const refused = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(checks, 2, 'both bot checks were met and retried');
  assert.equal(timers.clock.waits.length, 2);
  assert.equal(refused.reason, 'rejected', 'a transient read never turns a definite refusal into an unknown write');
  assert.equal(refused.refusal, 422);
  assert.equal(refused.detail, 'Already sold out.');
  assert.equal(journal.state, null, 'nothing is left pending');
  assert.equal(journal.flag, false);
  refuse = false;
  const retried = await cart.apply(freshDesired(), { expectedFingerprint: required(refused.cart).fingerprint });
  assert.equal(retried.status, 'applied', 'the next Add to cart dispatches the add again');
  assert.equal(posts(remote.requests).filter(([url]) => url.endsWith('cart/add.js')).length, 2);
});

test('a refused add whose cart stays unreadable is reported as unknown and leaves nothing open', async () => {
  for (const lines of [freshDesired, twoLines]) {
    const journal = memoryJournal();
    let soldOutNow = true;
    /** Shopify's bot check answers every cart read after a refused add, until the next page view. */
    let blocked = false;
    const remote = provider([ordinary], ({ url }) => {
      if (url.endsWith('cart/add.js') && soldOutNow) {
        blocked = true;
        return soldOut();
      }
      if (url.endsWith('cart.js') && blocked) return botCheck();
      return undefined;
    });
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
    // More refusals than the tab's four tombstones: none of them may block a later Add.
    for (let attempt = 0; attempt < 6; attempt++) {
      blocked = false;
      const before = await cart.read();
      const refused = await cart.apply(lines(), { expectedFingerprint: before.fingerprint });
      assert.equal(refused.reason, 'mutation_unresolved', 'a refused add can land in part, so it is never "refused"');
      assert.equal(journal.state, null, 'no tombstone either');
      assert.equal(journal.flag, false);
    }
    blocked = false;
    soldOutNow = false;
    const next = await cart.apply(lines(), { expectedFingerprint: (await cart.read()).fingerprint });
    assert.equal(next.status, 'applied', 'the next Add proceeds with no repair');
    assert.equal(posts(remote.requests).filter(([url]) => url.endsWith('cart/add.js')).length, 7);
    assert.equal(journal.state, null);
    assert.equal(journal.flag, false);
  }
});

test('an explicit repair after a refused add spends no tombstone; an unanswered one keeps it', async () => {
  for (const answered of [true, false]) {
    const journal = memoryJournal();
    let blocked = false;
    const remote = provider([ordinary], ({ url }) => {
      if (url.endsWith('cart/add.js') && !blocked) {
        blocked = true;
        if (answered) return soldOut();
        throw new TypeError('Failed to fetch');
      }
      if (url.endsWith('cart.js') && blocked && answered) return botCheck();
      return undefined;
    });
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
    const result = await cart.apply(freshDesired(), { expectedFingerprint: (await cart.read()).fingerprint });
    assert.equal(result.reason, 'mutation_unresolved');
    blocked = false;
    const repaired = await cart.apply([], { expectedFingerprint: (await cart.read()).fingerprint, repair: true });
    assert.equal(repaired.status, 'applied');
    assert.equal(journal.state === null, answered, answered ? 'nothing was in flight' : 'a late add stays refused');
  }
});

test('after a refused add that landed in part and met an unreadable cart, the next Add takes the landed line out', async () => {
  const journal = memoryJournal();
  let blocked = false;
  let sold = false;
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js') && !sold) {
      // Observed natively (24 Nov 2026): a 422 for 100,000 units, of which 50 were added.
      const [line] = required(body.items);
      items.push({ key: '42:landed', variant_id: 42, quantity: 50, properties: required(line).properties });
      blocked = true;
      return Response.json(
        {
          status: 422,
          message: 'Cart Error',
          description: 'Only 50 items were added to your cart due to availability.',
        },
        { status: 422 },
      );
    }
    if (url.endsWith('cart.js') && blocked) return botCheck();
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved', 'never reported as a refusal while a signed line may be there');
  assert.equal(journal.state, null, 'Shopify answered every write');
  assert.equal(journal.flag, false);
  blocked = false;
  const seen = await cart.read();
  assert.equal(required(seen.customized[0]).quantity, 50, 'the buyer sees the landed line');
  // The Designer has the whole cart signed anew for the next Add.
  sold = true;
  const again = await cart.apply(only42(3), { expectedFingerprint: seen.fingerprint });
  assert.equal(again.status, 'applied');
  assert.deepEqual(customizedOf(remote.items), [[42, 3, b42]]);
});

test('a refused partial add whose compensating removal goes unanswered stays unresolved', async () => {
  const journal = memoryJournal();
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js')) {
      // Shopify added the first line, then refused the second.
      const [first] = required(body.items);
      items.push({ key: '42:partial', variant_id: 42, quantity: 1, properties: required(first).properties });
      return soldOut();
    }
    if (url.endsWith('cart/update.js')) throw new TypeError('Failed to fetch');
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
  const before = await cart.read();
  const result = await cart.apply(twoLines(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved', 'the signed line may still be in the cart');
  assert.equal(journal.state?.phase, 'pending');
  assert.equal(remote.items.length, 2, 'the landed line is still there');
  // The same holds for a single line whose refusal is followed by a readable cart and a lost compensation.
  const single = memoryJournal();
  const lone = provider([ordinary], ({ url, body, items }) => {
    if (url.endsWith('cart/add.js')) {
      items.push({ key: '42:landed', variant_id: 42, quantity: 2, properties: required(body.items?.[0]).properties });
      return soldOut();
    }
    if (url.endsWith('cart/update.js')) throw new TypeError('Failed to fetch');
    return undefined;
  });
  const loneCart = createAjaxCartAdapter({ root: '/', fetchImpl: lone.fetchImpl, journal: single, ...fakeWaits() });
  const loneResult = await loneCart.apply(freshDesired(), {
    expectedFingerprint: (await loneCart.read()).fingerprint,
  });
  assert.equal(loneResult.reason, 'mutation_unresolved');
  assert.equal(single.state?.phase, 'pending');
});

test('a cart read retries a transient bot check or non-JSON answer at most twice', async () => {
  for (const [answer, ok] of [
    [[botCheck, botCheck], true],
    [[() => new Response('<html></html>', { status: 200 }), () => Response.json({}, { status: 503 })], true],
    [[botCheck, botCheck, botCheck], false],
  ] as const) {
    const queue: (() => Response)[] = [...answer];
    const remote = provider([ordinary], ({ url }) => (url.endsWith('cart.js') ? queue.shift()?.() : undefined));
    const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, ...fakeWaits() });
    if (ok) assert.equal((await cart.read()).items.length, 1);
    else await assert.rejects(cart.read());
    assert.equal(remote.requests.length, ok ? answer.length + 1 : 3);
  }
});

test('cart read retries in one application share a 12 s budget and stop when the caller aborts', async () => {
  const slow = () =>
    new Response('<!doctype html>', { status: 429, headers: { 'Content-Type': 'text/html', 'Retry-After': '10' } });
  // Retry-After 10 s: one retry fits the budget, a second would not.
  const throttled = provider([ordinary], ({ url, requests }) =>
    url.endsWith('cart.js') && requests.some((r) => r.url.endsWith('cart/add.js')) ? slow() : undefined,
  );
  const timers = fakeWaits();
  const cart = createAjaxCartAdapter({
    root: '/',
    fetchImpl: throttled.fetchImpl,
    journal: memoryJournal(),
    ...timers,
  });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'mutation_unresolved', 'an unread witness after an acknowledged add is unknown');
  assert.equal(timers.clock.waits.length, 1, 'witness and recovery reads share one budget');
  assert.ok((timers.clock.waits[0] ?? 0) >= 10_000 && (timers.clock.waits[0] ?? 0) <= 12_000);

  // Cancelling (or unmounting the Designer) aborts the waits, never a write in flight: no read is retried after it.
  const closing = new AbortController();
  const aborting = provider([ordinary], ({ url, requests }) => {
    if (url.endsWith('cart.js') && requests.some((r) => r.url.endsWith('cart/add.js'))) {
      closing.abort();
      return botCheck();
    }
    return undefined;
  });
  const abortable = createAjaxCartAdapter({ root: '/', fetchImpl: aborting.fetchImpl, journal: memoryJournal() });
  const started = Date.now();
  const aborted = await abortable.apply(freshDesired(), {
    expectedFingerprint: (await abortable.read()).fingerprint,
    signal: closing.signal,
  });
  assert.equal(aborted.reason, 'mutation_unresolved');
  assert.ok(Date.now() - started < 1000, 'no retry wait ran after the abort');
  assert.equal(posts(aborting.requests).length, 1, 'the add was sent once and nothing else was written');
});

declare global {
  interface Window {
    testCart: ReturnType<typeof createAjaxCartAdapter>;
  }
}

test("a refused add that landed in part and was undone never shows Shopify's wording (#643)", async () => {
  const journal = memoryJournal();
  const remote = provider([ordinary], ({ url, body, items }) => {
    if (!url.endsWith('cart/add.js')) return undefined;
    // Observed natively (24 Nov 2026): a 422 for 100,000 units, of which 50 were added.
    const [line] = required(body.items);
    items.push({ key: '42:landed', variant_id: 42, quantity: 50, properties: required(line).properties });
    return Response.json(
      { status: 422, message: 'Cart Error', description: 'Only 50 items were added to your cart due to availability.' },
      { status: 422 },
    );
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(result.reason, 'rejected');
  assert.equal(result.refusal, 422);
  assert.equal(result.undone, 'stock');
  assert.equal(result.detail, undefined);
  assert.deepEqual(remote.items, [ordinary], 'the cart ends as it started');
  assert.equal(journal.state, null);
});

test('an accepted add whose witness read stays rate-limited is undone and reported as unconfirmed (#643)', async () => {
  const journal = memoryJournal();
  let added = false;
  let checks = 0;
  const remote = provider([ordinary], ({ url }) => {
    if (url.endsWith('cart/add.js')) {
      added = true;
      return undefined;
    }
    // Shopify's bot check answers the witness read and both of its retries; the compensation read gets through.
    if (url.endsWith('cart.js') && added && checks < 3) {
      checks++;
      return botCheck();
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
  const before = await cart.read();
  const result = await cart.apply(freshDesired(), { expectedFingerprint: before.fingerprint });
  assert.equal(checks, 3);
  assert.equal(result.reason, 'rejected');
  assert.equal(result.undone, 'unconfirmed');
  assert.equal(result.detail, undefined);
  assert.deepEqual(remote.items, [ordinary], 'the accepted lines were removed again');
  assert.equal(journal.state, null);
});

test('an accepted in-place fallback whose witness read stays rate-limited is undone and reported as unconfirmed (#643)', async () => {
  const journal = memoryJournal();
  let swaps = 0;
  let checks = 0;
  const remote = provider([ordinary, line42, line43], ({ url }) => {
    // Add-first needs more of variant 42 than is in stock; the in-place swaps need none.
    if (url.endsWith('cart/add.js'))
      return Response.json(
        { status: 422, message: 'Cart Error', description: 'Only 8 of variant 42 in stock.' },
        { status: 422 },
      );
    if (url.endsWith('cart/change.js')) swaps++;
    // After both swaps, Shopify's bot check answers the witness read and both of its retries.
    if (url.endsWith('cart.js') && swaps === 2 && checks < 3) {
      checks++;
      return botCheck();
    }
    return undefined;
  });
  const cart = createAjaxCartAdapter({ root: '/', fetchImpl: remote.fetchImpl, journal, ...fakeWaits() });
  const before = await cart.read();
  const result = await cart.apply(setB(3, 3), { expectedFingerprint: before.fingerprint });
  assert.equal(checks, 3);
  assert.equal(result.reason, 'rejected');
  assert.equal(result.undone, 'unconfirmed');
  assert.equal(result.detail, undefined, "Shopify's original refusal no longer describes what happened");
  assert.deepEqual(
    customizedOf(remote.items),
    customizedOf([line42, line43]),
    'the swapped lines got their old carriers back',
  );
  assert.equal(journal.state, null);
});
