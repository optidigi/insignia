import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { type AjaxItem, fetchBody, lineCarriers, requestUrl } from './support.mts';

const bundle = await build({
  entryPoints: [new URL('../src/renewal.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const source = bundle.outputFiles[0];
assert(source);
const temporary = await mkdtemp(join(tmpdir(), 'insignia-cart-renewal-'));
const moduleFile = join(temporary, 'renewal.mjs');
await writeFile(moduleFile, source.text);
after(() => rm(temporary, { recursive: true, force: true }));
const { renewCartPrices, renewalMayPass } = (await import(
  pathToFileURL(moduleFile).href
)) as typeof import('../src/renewal.ts');

const quoteId = '11111111-1111-4111-8111-111111111111',
  applicationId = '22222222-2222-4222-8222-222222222222';
const group = {
  productId: '11',
  configRevisionId: 'revision',
  revisionContentHash: 'a'.repeat(64),
  design: {
    placements: [
      {
        placementId: 'front',
        methodId: 'print',
        stepId: 'small',
        artwork: { kind: 'deferred' as const, intentId: 'i' },
      },
    ],
    options: [],
  },
  variants: [{ variantId: '102', quantity: 2 }],
};
const LINE = '_insignia_line_v3';
const records = [
  { variantId: '102', unitMinor: '3033' },
  { variantId: '103', unitMinor: '3033' },
  { variantId: '104', unitMinor: '2000' },
];
/** Accepted quantities 2, 1, 1. The buyer then raised line 0 to 5 and removed line 1 with theme controls. */
const expired = lineCarriers(records, { set: 1, validThroughDay: 20000 });
const renewedSet = lineCarriers(records, { set: 2, validThroughDay: 30000 });
const accepted = [2, 1, 1];

function fixture(
  options: {
    renewable?: boolean;
    renew?: Response;
    renewedBuckets?: { variantId: string; index: number }[];
    initial?: AjaxItem[];
    move?: boolean;
    signal?: AbortSignal;
    /** Runs while the cart is read again between signing and writing. */
    reading?: () => void;
    cartState?: Response;
    /** Changes the cart as another tab or the theme does, right before the renewal answers. */
    meanwhile?: (items: AjaxItem[]) => AjaxItem[];
  } = {},
) {
  let items: AjaxItem[] = options.initial ?? [
    { key: 'ordinary', variant_id: 101, quantity: 3, properties: { Gift: 'Yes' } },
    { key: 'custom-0', variant_id: 102, quantity: 5, properties: { [LINE]: expired.carriers[0] ?? '' } },
    { key: 'custom-2', variant_id: 104, quantity: 1, properties: { [LINE]: expired.carriers[2] ?? '' } },
  ];
  const attributes: Record<string, string> = {};
  const values = new Map<string, string>([
    [
      'insignia-buyer-session:/apps/insignia',
      JSON.stringify({ capability: 'abc.def', sessionId: 's', expiresAt: new Date(Date.now() + 60000).toISOString() }),
    ],
  ]);
  const calls: string[] = [],
    writes: string[] = [],
    renewBodies: Record<string, unknown>[] = [],
    confirmBodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    const path = new URL(requestUrl(url), 'https://fixture.test').pathname;
    calls.push(path);
    if (path.endsWith('/v1/cart-state') && options.cartState) return options.cartState;
    if (path.endsWith('/v1/cart-state'))
      return Response.json({ groups: [group], quoteId, repairRequired: true, renewable: options.renewable ?? true });
    if (path.endsWith(`/v1/quotes/${quoteId}/renew`)) {
      renewBodies.push(JSON.parse(String(init.body)));
      if (options.meanwhile) items = options.meanwhile(items);
      return (
        options.renew ??
        Response.json({
          quoteId,
          setId: applicationId,
          validThroughDay: 30000,
          applicationId,
          buckets: (
            options.renewedBuckets ?? records.map((record, index) => ({ variantId: record.variantId, index }))
          ).map(({ variantId, index }) => ({
            variantId,
            quantity: accepted[index] ?? 1,
            properties: { [LINE]: renewedSet.carriers[index] ?? '' },
          })),
          desired: [group],
        })
      );
    }
    if (path.endsWith('/confirm')) confirmBodies.push(JSON.parse(String(init.body)));
    if (path.endsWith('/confirm')) return Response.json({ id: applicationId, status: 'APPLIED' });
    if (path.includes('/v1/')) throw new Error(`unexpected buyer call ${path}`);
    if (init.method === 'POST') {
      writes.push(path);
      const body = fetchBody(init);
      if (path.endsWith('/cart/update.js')) {
        if (body.updates) items = items.filter((item) => body.updates?.[item.key] !== 0);
        if (body.attributes) Object.assign(attributes, body.attributes);
      } else if (path.endsWith('/cart/add.js'))
        for (const item of body.items ?? [])
          items.push({
            key: `renewed-${item.id}`,
            variant_id: item.id,
            quantity: item.quantity,
            properties: item.properties,
          });
    }
    if (init.method !== 'POST' && renewBodies.length) options.reading?.();
    return Response.json({ items, attributes, currency: 'USD' });
  };
  const run = async (tabs = 1) => {
    const events: string[] = [];
    const previous = Reflect.get(globalThis, 'window');
    const target = new EventTarget();
    target.addEventListener('insignia-cart-updated', (event) => events.push(event.type));
    Reflect.set(globalThis, 'window', target);
    try {
      const input: Parameters<typeof renewCartPrices>[0] = {
        proxyBase: '/apps/insignia',
        cartRoot: '/',
        productId: '11',
        country: 'US',
        marketId: '42',
        ...(options.move
          ? { move: { set: expired.carriers[0]?.slice(0, 236) ?? '', country: 'US', marketId: '42' } }
          : {}),
        storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) },
        sessionStore: {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => void values.set(key, value),
          removeItem: (key) => void values.delete(key),
        },
        fetchImpl,
        ...(options.signal ? { signal: options.signal } : {}),
      };
      const results = await Promise.all(Array.from({ length: tabs }, () => renewCartPrices(input)));
      return { result: results.every(Boolean), events };
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, 'window');
      else Reflect.set(globalThis, 'window', previous);
    }
  };
  return { run, calls, writes, renewBodies, confirmBodies, items: () => items, attributes, storage: values };
}

test('an expired set renews per quote and keeps current cart quantities and removals', async () => {
  const f = fixture();
  const { result, events } = await f.run();
  assert.equal(result, true);
  assert.equal(f.calls.includes('/apps/insignia/v1/sessions'), false, 'renewal uses the owning tab session only');
  const [body] = f.renewBodies;
  assert.ok(body);
  assert.equal(body.capability, 'abc.def');
  assert.equal(body.country, 'US');
  assert.equal(body.marketId, '42');
  assert.deepEqual(body.groups, [group]);
  assert.deepEqual(body.capacity, {
    ordinaryLineCount: 1,
    inputBytes: (body.capacity as { inputBytes: number }).inputBytes,
  });
  assert.match(String(body.idempotencyKey), /^[0-9a-f-]{36}$/);
  // The renewed carriers replace the current lines by signed index at the current quantities (5 and 1);
  // the removed line 1 stays removed although the renewed set signs it too.
  assert.deepEqual(
    f.items().map((item) => [item.key, item.variant_id, item.quantity, item.properties]),
    [
      ['ordinary', 101, 3, { Gift: 'Yes' }],
      ['renewed-102', '102', 5, { [LINE]: renewedSet.carriers[0] }],
      ['renewed-104', '104', 1, { [LINE]: renewedSet.carriers[2] }],
    ],
  );
  assert.deepEqual(f.attributes, {}, 'no cart-level quote attribute is written');
  // The renewed lines are added before the expired ones are removed.
  assert.deepEqual(f.writes, ['/cart/add.js', '/cart/update.js']);
  assert.ok(f.calls.includes(`/apps/insignia/v1/cart-applications/${applicationId}/confirm`));
  assert.deepEqual(
    (f.confirmBodies[0]?.vector as { quantity: number }[] | undefined)?.map((bucket) => bucket.quantity),
    [5, 1],
  );
  assert.deepEqual(events, ['insignia-cart-updated']);
});

test('a set the server does not call renewable leaves the cart to Designer repair', async () => {
  const f = fixture({ renewable: false });
  assert.equal((await f.run()).result, false);
  assert.deepEqual(f.renewBodies, []);
  assert.deepEqual(f.writes, []);
});

test('REVIEW_REQUIRED or entitlement denial never writes the cart', async () => {
  for (const [status, code] of [
    [409, 'REVIEW_REQUIRED'],
    [403, 'ENTITLEMENT_DENIED'],
  ] as const) {
    const f = fixture({ renew: Response.json({ code, message: 'x', requestId: 'r' }, { status }) });
    await assert.rejects(f.run(), (error: { code?: string }) => error.code === code);
    assert.deepEqual(f.writes, []);
  }
});

test('a renewed set without a carrier for a current line, or for another variant, is not applied', async () => {
  for (const renewedBuckets of [
    [
      { variantId: '102', index: 0 },
      { variantId: '103', index: 1 },
    ],
    [
      { variantId: '102', index: 0 },
      { variantId: '999', index: 2 },
    ],
  ]) {
    const f = fixture({ renewedBuckets });
    assert.equal((await f.run()).result, false);
    assert.deepEqual(f.writes, []);
  }
});

/** Line 0 split by a "Buy X get Y" discount into a paid and a free part with the byte-identical carrier. */
const splitCart = (second: Partial<AjaxItem> & Record<string, unknown> = {}): AjaxItem[] => [
  { key: 'ordinary', variant_id: 101, quantity: 3, properties: { Gift: 'Yes' } },
  { key: 'custom-0-paid', variant_id: 102, quantity: 3, properties: { [LINE]: expired.carriers[0] ?? '' } },
  { key: 'custom-2', variant_id: 104, quantity: 1, properties: { [LINE]: expired.carriers[2] ?? '' } },
  {
    key: 'custom-0-free',
    variant_id: 102,
    quantity: 2,
    properties: { [LINE]: expired.carriers[0] ?? '' },
    ...second,
  } as AjaxItem,
];

test('a split signed line renews as one line of its summed quantity', async () => {
  const f = fixture({ initial: splitCart() });
  const { result } = await f.run();
  assert.equal(result, true);
  assert.deepEqual(
    f.items().map((item) => [item.key, item.variant_id, item.quantity, item.properties]),
    [
      ['ordinary', 101, 3, { Gift: 'Yes' }],
      ['renewed-102', '102', 5, { [LINE]: renewedSet.carriers[0] }],
      ['renewed-104', '104', 1, { [LINE]: renewedSet.carriers[2] }],
    ],
  );
  assert.deepEqual(
    (f.confirmBodies[0]?.vector as { quantity: number }[] | undefined)?.map((bucket) => bucket.quantity),
    [5, 1],
  );
});

test('two lines on one signed index that are not one split line are not renewed', async () => {
  const other = lineCarriers(records, { set: 3, validThroughDay: 20000 }).carriers[0] ?? '';
  for (const second of [{ properties: { [LINE]: other } }, { selling_plan_allocation: { selling_plan: { id: 7 } } }]) {
    const f = fixture({ initial: splitCart(second) });
    assert.equal((await f.run()).result, false);
    assert.deepEqual(f.writes, []);
  }
});

test('renewal still succeeds in a tab whose earlier unknown write was retired by explicit repair (N2)', async () => {
  const f = fixture();
  // The tombstone of an abandoned, unrelated set stays for the session and is reported as late_effects_possible.
  const tombstone = 'c'.repeat(64);
  f.storage.set(
    'insignia-cart-intent-v1',
    JSON.stringify({
      version: 1,
      phase: 'abandoned',
      before: tombstone,
      goal: tombstone,
      quote: tombstone,
      abandoned: [tombstone],
    }),
  );
  f.storage.set('insignia-cart-unresolved-v2', '1');
  const { result } = await f.run();
  assert.equal(result, true);
  assert.deepEqual(f.writes, ['/cart/add.js', '/cart/update.js']);
});

// After a country change the set itself is still valid, so the server never calls it `renewable`; it names the owned quote.
const moved = { move: true, renewable: false };

test('a set from another country renews at the cart quantities, with removed and split lines', async () => {
  for (const initial of [undefined, splitCart()]) {
    const f = fixture({ ...moved, initial });
    assert.equal((await f.run()).result, true);
    assert.equal(f.renewBodies.length, 1);
    assert.equal(f.renewBodies[0]?.country, 'US');
    assert.deepEqual(
      f.items().map((item) => [item.key, item.quantity]),
      [
        ['ordinary', 3],
        ['renewed-102', 5],
        ['renewed-104', 1],
      ],
    );
  }
});

test('two tabs renew a set from another country once', async () => {
  const f = fixture(moved);
  assert.equal((await f.run(2)).result, true, 'the second tab only shows the cart again');
  assert.equal(f.renewBodies.length, 1);
  assert.deepEqual(f.writes, ['/cart/add.js', '/cart/update.js']);
});

test('a quantity changed while the set was signed again is kept', async () => {
  const f = fixture({
    ...moved,
    meanwhile: (items) => items.map((item) => (item.key === 'custom-0' ? { ...item, quantity: 7 } : item)),
  });
  assert.equal((await f.run()).result, true);
  assert.equal(f.renewBodies.length, 1);
  assert.deepEqual(
    f.items().map((item) => [item.key, item.quantity]),
    [
      ['ordinary', 3],
      ['renewed-102', 7],
      ['renewed-104', 1],
    ],
  );
});

test('lines of another set that arrived meanwhile are left alone', async () => {
  const other = lineCarriers(records, { set: 3 }).carriers[0] ?? '';
  const f = fixture({
    ...moved,
    meanwhile: (items) => [...items, { key: 'new', variant_id: 102, quantity: 1, properties: { [LINE]: other } }],
  });
  assert.equal((await f.run()).result, false);
  assert.deepEqual(f.writes, []);
});

test('a refused country change writes nothing, and only a missing answer may be tried again', async () => {
  for (const [status, code, reason, mayPass] of [
    [409, 'REVIEW_REQUIRED', undefined, false],
    [403, 'ENTITLEMENT_DENIED', undefined, false],
    [429, 'RATE_LIMITED', 'SESSION_QUOTA', false],
    [503, 'UNAVAILABLE', undefined, true],
  ] as const) {
    const refusal = Response.json({ code, message: 'x', requestId: 'r', details: { reason } }, { status });
    // Another session's lines are already refused when they are read (cart-state).
    for (const answer of [{ renew: refusal }, { cartState: refusal.clone() }]) {
      const f = fixture({ ...moved, ...answer });
      await assert.rejects(f.run(), (error) => renewalMayPass(error) === mayPass, `${status} ${code}`);
      assert.deepEqual(f.writes, []);
    }
  }
  assert.equal(renewalMayPass(new TypeError('Failed to fetch')), true);
});

test('a renewal whose time is up starts nothing new', async () => {
  // Another tab holds the lock and never lets go.
  let free = () => {};
  void navigator.locks.request('insignia-cart-renewal', () => new Promise<void>((resolve) => (free = resolve)));
  const waiting = fixture({ ...moved, signal: AbortSignal.timeout(50) });
  await assert.rejects(waiting.run(), (error) => renewalMayPass(error));
  assert.deepEqual(waiting.calls, []);
  free();

  // The time passes while the cart is read once more, right before the first write.
  const reading = new AbortController();
  const read = fixture({ ...moved, signal: reading.signal, reading: () => reading.abort() });
  await assert.rejects(read.run(), (error) => renewalMayPass(error));
  assert.equal(read.renewBodies.length, 1);
  assert.deepEqual(read.writes, []);
  assert.equal(read.storage.has('insignia-cart-unresolved-v2'), false, 'nothing is left to recover');

  // The time passes while the server signs.
  const late = new AbortController();
  const signed = fixture({
    ...moved,
    signal: late.signal,
    meanwhile: (items) => {
      late.abort();
      return items;
    },
  });
  await assert.rejects(signed.run(), (error) => renewalMayPass(error));
  assert.equal(signed.renewBodies.length, 1);
  assert.deepEqual(signed.writes, []);
});
