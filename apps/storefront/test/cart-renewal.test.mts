import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { signedLine } from '../src/cart-review.ts';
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
const { cartStanding, cartStandingOnce, removeGoneItems, renewCartPrices } = (await import(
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
    /** Answers the cart check itself. */
    cartState?: () => Response;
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
    if (path.endsWith('/v1/cart-state') && options.cartState) return options.cartState();
    if (path.endsWith('/v1/cart-state'))
      return Response.json({ groups: [group], quoteId, repairRequired: true, renewable: options.renewable ?? true });
    if (path.endsWith(`/v1/quotes/${quoteId}/renew`)) {
      renewBodies.push(JSON.parse(String(init.body)));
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
    return Response.json({ items, attributes, currency: 'USD' });
  };
  const withEvents = async <T,>(
    work: (input: Parameters<typeof renewCartPrices>[0]) => Promise<T>,
  ): Promise<{ result: T; events: string[] }> => {
    const events: string[] = [];
    const previous = Reflect.get(globalThis, 'window');
    const target = new EventTarget();
    target.addEventListener('insignia-cart-updated', (event) => events.push(event.type));
    Reflect.set(globalThis, 'window', target);
    try {
      const result = await work({
        proxyBase: '/apps/insignia',
        cartRoot: '/',
        productId: '11',
        country: 'US',
        marketId: '42',
        storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) },
        sessionStore: {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => void values.set(key, value),
          removeItem: (key) => void values.delete(key),
        },
        fetchImpl,
      });
      return { result, events };
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, 'window');
      else Reflect.set(globalThis, 'window', previous);
    }
  };
  const run = () => withEvents(renewCartPrices);
  const standing = (session = true) => withEvents((input) => cartStanding({ ...input, session, signedLine }));
  const standingOnce = () => {
    const lines = items.map(({ key, quantity }) => ({ key, quantity }));
    return withEvents((input) => cartStandingOnce({ ...input, session: true, signedLine }, lines, false));
  };
  const remove = (session = true) => withEvents((input) => removeGoneItems({ ...input, session, signedLine }));
  return {
    run,
    standing,
    standingOnce,
    remove,
    calls,
    writes,
    renewBodies,
    confirmBodies,
    items: () => items,
    attributes,
    storage: values,
  };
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

test('a renewed line keeps its readable label, and one it cannot use never stops the renewal', async () => {
  const LABEL = '_customized_label';
  const line = (index: number, label: string | null) => ({
    key: `custom-${index}`,
    variant_id: Number(records[index]?.variantId),
    quantity: 1,
    properties: { [LINE]: expired.carriers[index] ?? '', [LABEL]: label },
  });
  const f = fixture({ initial: [line(0, 'Personalisiert: Vorne'), line(1, 'x'.repeat(20000)), line(2, null)] });
  assert.equal((await f.run()).result, true);
  assert.deepEqual(
    f.items().map((item) => item.properties),
    [
      { [LINE]: renewedSet.carriers[0], [LABEL]: 'Personalisiert: Vorne' },
      { [LINE]: renewedSet.carriers[1] },
      { [LINE]: renewedSet.carriers[2] },
    ],
  );
  assert.ok(!JSON.stringify([f.renewBodies, f.confirmBodies]).includes(LABEL), 'the server never gets the label');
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

/** The per-item answer (#1301): the states in the order of the customized lines. */
const answers = (keys: string[], states: ('keep' | 'gone' | 'named')[], renewable = false) =>
  Response.json({
    groups: states.includes('keep') ? [group] : [],
    labels: {},
    renewable,
    ...(renewable ? { quoteId } : {}),
    items: keys.map((key, index) => ({ key, state: states[index], ...(states[index] === 'keep' ? { group: 0 } : {}) })),
  });

test('"Remove it" takes only the customized items out that can’t be ordered anymore (#1301)', async () => {
  const current = lineCarriers(records, { set: 4, validThroughDay: 30000 });
  const mixed: AjaxItem[] = [
    { key: 'ordinary', variant_id: 101, quantity: 3, properties: { Gift: 'Yes' } },
    { key: 'gone', variant_id: 102, quantity: 5, properties: { [LINE]: expired.carriers[0] ?? '' } },
    { key: 'good', variant_id: 102, quantity: 1, properties: { [LINE]: current.carriers[0] ?? '' } },
    { key: 'unsure', variant_id: 104, quantity: 1, properties: { [LINE]: expired.carriers[2] ?? '' } },
  ];
  const f = fixture({
    initial: mixed,
    cartState: () => answers(['gone', 'good', 'unsure'], ['gone', 'keep', 'named']),
  });
  assert.deepEqual((await f.standing()).result, { gone: 5, goneKeys: ['gone'], renewable: false });
  assert.deepEqual(f.writes, [], 'asking changes nothing');
  const { result, events } = await f.remove();
  assert.equal(result, true);
  assert.deepEqual(
    f.items().map(({ key, quantity }) => [key, quantity]),
    [
      ['ordinary', 3],
      ['good', 1],
      ['unsure', 1],
    ],
  );
  assert.deepEqual(events, ['insignia-cart-updated']);
});

test('without a session an item is gone only once its days are over everywhere, and no session is made', async () => {
  const day = Math.floor(Date.now() / 86400000);
  const line = (key: string, validThroughDay: number, country?: string): AjaxItem => ({
    key,
    variant_id: 102,
    quantity: 1,
    properties: {
      [LINE]: lineCarriers(records, { validThroughDay, ...(country ? { country } : {}) }).carriers[0] ?? '',
    },
  });
  const f = fixture({
    initial: [
      line('over', day - 2),
      // It is still that day in the west.
      line('last-day', day - 1),
      line('other-country', day + 2, 'CA'),
      { key: 'unreadable', variant_id: 102, quantity: 1, properties: { [LINE]: 'x' } },
    ],
  });
  assert.deepEqual((await f.standing(false)).result, { gone: 1, goneKeys: ['over'], renewable: false });
  assert.equal((await f.remove(false)).result, true);
  assert.deepEqual(
    f.items().map(({ key }) => key),
    ['last-day', 'other-country', 'unreadable'],
  );
  assert.deepEqual(
    f.calls.filter((path) => path.includes('/v1/')),
    [],
  );
});

test('an unreachable server, an older one and a wrong country or currency call nothing gone (#1301)', async () => {
  const before = fixture().items();
  const outage = fixture({ cartState: () => Response.json({ code: 'UNAVAILABLE' }, { status: 503 }) });
  await assert.rejects(outage.standing());
  await assert.rejects(outage.remove());
  assert.deepEqual(outage.items(), before);
  const older = fixture({ renewable: false });
  assert.deepEqual((await older.standing()).result, { gone: 0, goneKeys: [], renewable: false });
  await older.remove();
  assert.deepEqual(older.items(), before);
  const elsewhere = fixture({ cartState: () => answers(['custom-0', 'custom-2'], ['named', 'named']) });
  assert.deepEqual((await elsewhere.standing()).result, { gone: 0, goneKeys: [], renewable: false });
  await elsewhere.remove();
  assert.deepEqual(elsewhere.items(), before);
  assert.deepEqual([...outage.writes, ...older.writes, ...elsewhere.writes], []);
});

test('"Renew prices" stays for an expired set that this session can renew (#1301)', async () => {
  const f = fixture({ cartState: () => answers(['custom-0', 'custom-2'], ['keep', 'keep'], true) });
  assert.deepEqual((await f.standing()).result, { gone: 0, goneKeys: [], renewable: true });
  assert.equal((await f.run()).result, true);
});

test('a failed answer about the cart is forgotten, and the next one is kept (#1387)', async () => {
  let fails = true;
  const f = fixture({
    cartState: () =>
      fails
        ? new Response('{}', { status: 500 })
        : Response.json({ groups: [group], quoteId, repairRequired: true, renewable: true }),
  });
  const asked = () => f.calls.filter((path) => path.endsWith('/v1/cart-state')).length;
  await assert.rejects(f.standingOnce());
  assert.equal(asked(), 1, 'a failure is not asked for again by itself');
  fails = false;
  const known = { gone: 0, goneKeys: [], renewable: true };
  assert.deepEqual((await f.standingOnce()).result, known);
  assert.equal(asked(), 2);
  assert.deepEqual((await f.standingOnce()).result, known);
  assert.equal(asked(), 2, 'an answer is asked for once');
});
