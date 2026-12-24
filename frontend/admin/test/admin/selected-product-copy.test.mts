import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema, type MethodDraftBinding, placementProductSchema } from '@insignia/contracts';
import { createDemoPlacementSetupCopyPorts } from '../../examples/admin/support/placement-setup-copy-demo.mts';
import { createSelectedProductCopyPorts } from '../../src/islands/selected-product-copy.ts';
import { copyPlacementSetup } from '../../src/placement/placement-setup-copy.mts';

const intent = {
  sourceSignature: 'a'.repeat(64),
  selectedViewIds: ['front'],
  includeMethods: true,
  includePrices: true,
};
const targetId = 'gid://shopify/Product/111';
const source = placementProductSchema.parse({
  id: 'gid://shopify/Product/222',
  title: 'Source',
  images: [],
  methods: [{ id: 'print', name: 'Printing', pricing: 'product', amount: '' }],
  views: [
    {
      id: 'front',
      name: 'Front',
      imageUrl: 'https://assets.example/front.png',
      imageWidth: 800,
      imageHeight: 800,
      placements: [
        {
          id: 'chest',
          name: 'Chest',
          rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
          widthCm: '10',
          heightCm: '10',
          methodIds: ['print'],
          sizes: [{ id: 'small', name: 'Small', widthPercent: '100', prices: { print: '4.00' } }],
          logoLaterAllowed: false,
        },
      ],
    },
  ],
});
const base = MerchantDraftSchema.parse({
  version: 'm5-merchant-draft-v1',
  mode: 'required',
  shopCurrency: 'USD',
  methods: [],
  placements: [],
  productionOptions: [],
  pricingRules: [],
  geometry: { version: 'm5-geometry-v1', views: [], steps: [] },
  selectedSetup: {
    version: 'selected-product-setup-v1',
    methodBindings: {},
    product: { id: targetId, title: 'Target', images: [], methods: [], views: [] },
  },
});
const authority = {
  version: 'merchant-preferences-v1',
  authority: 'a'.repeat(64),
  canEdit: true,
  shop: 'example.myshopify.com',
  guidanceVersion: '0',
  wordingVersion: '0',
  notificationsVersion: '0',
  notifications: { customerArtworkEmail: true },
  guidance: { dismissed: false, completedSteps: [] },
  overlays: { en: { locale: 'en', messages: {} } },
};
const field = (value: string, source: 'catalog' | 'product' = 'catalog') => ({ source, value });
const libraryId = 'cc756ade-f50a-4f5c-94b7-fd320a7a75e6';
const link = (prices: MethodDraftBinding['prices']): MethodDraftBinding => ({
  catalogMethodId: libraryId,
  observedVersion: '1',
  name: field('Printing'),
  explanation: field(''),
  translations: { nl: { name: field('Eigen naam', 'product') } },
  prices,
  review: null,
});
/** One size follows the method's €5, the other has its own €8. */
const links = {
  print: link({
    default: field('5.00'),
    '["chest","small"]': field('5.00'),
    '["chest","large"]': field('8.00', 'product'),
  }),
};
const twoPrices = structuredClone(source);
twoPrices.views[0]!.placements[0]!.sizes = [
  { id: 'small', name: 'Small', widthPercent: '50', prices: { print: '5.00' } },
  { id: 'large', name: 'Large', widthPercent: '100', prices: { print: '8.00' } },
];
type CatalogMethod = { pricing: 'fixed' | 'product'; amount: string; currency: string };
const library = (method: Partial<CatalogMethod> | null = {}) => ({
  currency: 'USD',
  methods: method
    ? [
        {
          version: '1',
          currency: method.currency ?? 'USD',
          configuration: {
            id: libraryId,
            name: 'Printing',
            explanation: '',
            pricing: method.pricing ?? 'fixed',
            amount: method.amount ?? '5.00',
            assignment: 'manual',
            productIds: [],
            tags: [],
            tagMatch: 'any',
          },
        },
      ]
    : [],
});
function fixture(loseReply = false, methods: object = library()) {
  const memory = new Map<string, string>();
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
    removeItem: (key: string) => {
      memory.delete(key);
    },
  };
  let draft = structuredClone(base),
    version = '1',
    lose = loseReply;
  const writes: { key: string | null; body: string }[] = [];
  const request = async (path: string, init?: RequestInit): Promise<unknown> => {
    if (path === '/api/admin/preferences') return authority;
    if (path === '/api/admin/methods?view=catalog') return methods;
    if (!init?.method)
      return {
        product: { id: targetId, title: 'Target', status: 'ACTIVE', imageUrl: null, images: [], variants: [] },
        config: {
          configId: 'target-config',
          installationGeneration: '1',
          currentShopCurrency: 'USD',
          draftVersion: version,
          draft,
          publication: {
            state: 'DRAFT',
            revisionId: null,
            sourceDraftVersion: null,
            requestKey: null,
            activeRevisionId: null,
            reason: null,
            requiresAllChannelHold: false,
            functionReadiness: null,
          },
          publishEligibility: { allowed: true, reason: null },
        },
      };
    const body = String(init.body);
    writes.push({ key: new Headers(init.headers).get('Idempotency-Key'), body });
    draft = MerchantDraftSchema.parse(JSON.parse(body).draft);
    version = '2';
    if (lose) {
      lose = false;
      throw new Error('Reply lost after copy commit');
    }
    return { kind: 'saved', draftVersion: version };
  };
  return { storage, request, writes };
}
function prepare(target: ReturnType<typeof placementProductSchema.parse>) {
  const copied = copyPlacementSetup(source, target, {
    selectedViewIds: ['front'],
    includeMethods: true,
    includePrices: true,
    defaultSizeName: 'Standard',
  });
  if (copied.kind !== 'copied') throw new Error('Copy should prepare an empty target');
  return copied.product;
}
test('real copy saves a snapshot with the links of its source, new identities and required alignment review', async () => {
  const f = fixture(),
    ports = createSelectedProductCopyPorts(f);
  await ports.load(new AbortController().signal);
  const [{ product: target } = { product: null }] = await ports.hydrate([targetId], new AbortController().signal);
  assert.ok(target);
  assert.equal(ports.inspect(target).readiness, 'ready');
  const copied = copyPlacementSetup(source, target, {
    selectedViewIds: ['front'],
    includePrices: true,
    defaultSizeName: 'Standard',
    sourceLinks: { print: link({ default: field(''), '["chest","small"]': field('4.00', 'product') }) },
  });
  assert.ok(copied.kind === 'copied');
  await ports.save(copied.product, intent, copied.links);
  const payload = JSON.parse(f.writes[0]?.body ?? '{}').draft.selectedSetup;
  const { id: placementId, sizes } = payload.product.views[0].placements[0];
  assert.deepEqual(payload.methodBindings, {
    print: link({ default: field(''), [JSON.stringify([placementId, sizes[0].id])]: field('4.00', 'product') }),
  });
  assert.notEqual(payload.product.views[0].id, 'front');
  assert.equal(payload.product.views[0].imageUrl, '');
  assert.equal(payload.product.views[0].needsAlignmentReview, true);
  assert.equal(payload.product.views[0].placements[0].sizes[0].prices.print, '4.00');
  assert.equal(ports.inspect(target).readiness, 'configured');
  await assert.rejects(() => ports.save(copied.product, intent, {}), /already configured/);
  assert.equal(f.writes.length, 1);
});
/** The copy's price links by size name. */
function linked(result: ReturnType<typeof copyPlacementSetup>) {
  assert.ok(result.kind === 'copied');
  assert.ok(result.links.print);
  const { prices, ...texts } = result.links.print;
  const placement = result.product.views[0]!.placements[0]!;
  const bySize = placement.sizes.map((size) => [size.name, prices[JSON.stringify([placement.id, size.id])]]);
  assert.equal(Object.keys(prices).length, placement.sizes.length + (prices.default ? 1 : 0), 'no old keys');
  return { texts, default: prices.default, ...Object.fromEntries(bySize) };
}
const copyOptions = { selectedViewIds: ['front'], includePrices: true, defaultSizeName: 'Standard' };
const emptyTarget = base.selectedSetup!.product;

test('an own price of €8 stays €8 in the copy, under the new placement and size ids', () => {
  const { prices: _, ...texts } = links.print;
  assert.deepEqual(linked(copyPlacementSetup(twoPrices, emptyTarget, { ...copyOptions, sourceLinks: links })), {
    texts,
    default: field('5.00'),
    Small: field('5.00'),
    Large: field('8.00', 'product'),
  });
  assert.deepEqual(links.print.prices['["chest","large"]'], field('8.00', 'product'), 'the source keeps its links');
});

test('without the prices per size an own price stays own and empty, and a followed one keeps following', () => {
  const copied = copyPlacementSetup(twoPrices, emptyTarget, {
    ...copyOptions,
    includePrices: false,
    sourceLinks: links,
  });
  const { Small, Large } = linked(copied);
  assert.deepEqual([Small, Large], [field('5.00'), field('', 'product')]);
});

test('one own price for the whole method stays own', () => {
  const fixed = structuredClone(twoPrices);
  Object.assign(fixed.methods[0]!, { pricing: 'fixed', amount: '9.00' });
  const own = field('9.00', 'product');
  const sourceLinks = { print: link({ default: own, '["chest","small"]': own, '["chest","large"]': own }) };
  const copied = linked(copyPlacementSetup(fixed, emptyTarget, { ...copyOptions, includePrices: false, sourceLinks }));
  assert.deepEqual([copied.default, copied.Small, copied.Large], [own, own, own]);
});

test('a method the target already has keeps its link and gets only the new sizes', () => {
  const kept = { ...links.print, name: field('Target name', 'product') };
  for (const { method, price, sizes } of [
    {
      method: { pricing: 'fixed' as const, amount: '7.00' },
      price: field('7.00', 'product'),
      sizes: [field('7.00', 'product'), field('7.00', 'product')],
    },
    {
      method: { pricing: 'product' as const, amount: '' },
      price: field('5.00'),
      sizes: [field('5.00'), field('8.00', 'product')],
    },
  ]) {
    const target = { ...emptyTarget, methods: [{ id: 'print', name: 'Target name', ...method }] };
    const copied = linked(
      copyPlacementSetup(twoPrices, target, {
        ...copyOptions,
        sourceLinks: links,
        targetLinks: { print: { ...kept, prices: { default: price } } },
      }),
    );
    assert.deepEqual(copied.texts.name, field('Target name', 'product'));
    assert.deepEqual([copied.default, copied.Small, copied.Large], [price, ...sizes]);
  }
  // Without a link of its own the target's method stays the product's own.
  const target = { ...emptyTarget, methods: [{ id: 'print', name: 'Own', pricing: 'fixed' as const, amount: '7.00' }] };
  const copied = copyPlacementSetup(twoPrices, target, { ...copyOptions, sourceLinks: links });
  assert.ok(copied.kind === 'copied');
  assert.deepEqual(copied.links, {});
});

test('a deleted method is copied without its link, and a price in another currency becomes the copy’s own', async () => {
  for (const [methods, expected] of [
    [library(null), {}],
    [library({ currency: 'EUR' }), { print: ['product', 'product', 'product'] }],
    // A method without a price of its own has none in another currency either.
    [library({ currency: 'EUR', pricing: 'product', amount: '' }), { print: ['catalog', 'catalog', 'product'] }],
  ] as const) {
    const f = fixture(false, methods);
    const ports = createSelectedProductCopyPorts(f);
    await ports.load(new AbortController().signal);
    const [snapshot] = await ports.hydrate([targetId], new AbortController().signal);
    assert.ok(snapshot?.product);
    const copied = copyPlacementSetup(twoPrices, snapshot.product, { ...copyOptions, sourceLinks: links });
    assert.ok(copied.kind === 'copied');
    await ports.save(copied.product, intent, copied.links);
    const saved: Record<string, MethodDraftBinding> = JSON.parse(f.writes[0]!.body).draft.selectedSetup.methodBindings;
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(saved).map(([id, { prices }]) => [id, Object.values(prices).map(({ source }) => source)]),
      ),
      expected,
    );
  }
});

test('a partial copy retry settles only its original exact saved intent, not freshly regenerated ids', async () => {
  const f = fixture(true),
    ports = createSelectedProductCopyPorts(f);
  await ports.load(new AbortController().signal);
  const [{ product: target } = { product: null }] = await ports.hydrate([targetId], new AbortController().signal);
  if (!target) throw new Error('Target expected');
  // Without links, as a copy from before #1399 still waits.
  await assert.rejects(() => ports.save(prepare(target), intent, {}), /lost/);
  const reloaded = createSelectedProductCopyPorts(f);
  await reloaded.load(new AbortController().signal);
  const [{ product: observedTarget } = { product: null }] = await reloaded.hydrate(
    [targetId],
    new AbortController().signal,
  );
  if (!observedTarget) throw new Error('Target expected after reload');
  assert.equal(reloaded.inspect(observedTarget).readiness, 'ready');
  await assert.rejects(
    () => reloaded.save(prepare({ ...observedTarget, views: [] }), { ...intent, includePrices: false }, {}),
    /original copy intent/,
  );
  await reloaded.save(prepare({ ...observedTarget, views: [] }), intent, links);
  assert.deepEqual(
    f.writes[1],
    f.writes[0],
    'a retry uses original CAS/key/snapshot despite regenerated local copy ids',
  );
  assert.equal(reloaded.inspect(observedTarget).readiness, 'configured');
});

test('the time limit for reading a product does not cut off the copy saved after it', async () => {
  const f = fixture();
  const reading = new AbortController();
  const ports = createSelectedProductCopyPorts({
    ...f,
    request: async (path, init) => {
      init?.signal?.throwIfAborted();
      return f.request(path, init);
    },
  });
  await ports.load(new AbortController().signal);
  const [{ product: target } = { product: null }] = await ports.hydrate([targetId], reading.signal);
  assert.ok(target);
  reading.abort();
  await ports.save(prepare(target), intent, {});
  assert.equal(f.writes.length, 1);
});

test('independent copied methods do not share mutable translated descriptions with the source', () => {
  const candidate = structuredClone(source);
  const method = candidate.methods[0];
  if (!method) throw new Error('Method expected');
  method.translations = { nl: { name: 'Bedrukken', explanation: 'Originele uitleg' } };
  const empty = placementProductSchema.parse({ id: targetId, title: 'Target', images: [], methods: [], views: [] });
  const copied = copyPlacementSetup(candidate, empty, {
    selectedViewIds: ['front'],
    includeMethods: true,
    includePrices: true,
    defaultSizeName: 'Standard',
  });
  if (copied.kind !== 'copied') throw new Error('Copy expected');
  assert.ok(method.translations?.nl);
  method.translations.nl.explanation = 'Later gewijzigd';
  assert.equal(copied.product.methods[0]?.translations?.nl?.explanation, 'Originele uitleg');
});
test('independent copy preserves retained production definitions and labels using fresh option/value identities', () => {
  const retained = {
    ...source,
    productionChoices: {
      definitions: [{ id: 'thread', allowedValueIds: ['blue', 'red'] }],
      labels: { options: { thread: 'Thread colour' }, values: { thread: { blue: 'Blue', red: 'Red' } } },
    },
  };
  let next = 0;
  const result = copyPlacementSetup(retained, base.selectedSetup!.product, {
    selectedViewIds: ['front'],
    includeMethods: true,
    includePrices: true,
    defaultSizeName: 'Standard',
    createId: (kind) => `${kind}-${++next}`,
  });
  assert.equal(result.kind, 'copied');
  if (result.kind !== 'copied') throw new Error('copy');
  const choice = result.product.productionChoices!;
  assert.notEqual(choice.definitions[0]?.id, 'thread');
  assert.equal(choice.definitions[0]?.allowedValueIds.includes('blue'), false);
  assert.deepEqual(Object.values(choice.labels.options ?? {}), ['Thread colour']);
  assert.deepEqual(Object.values(Object.values(choice.labels.values ?? {})[0] ?? {}), ['Blue', 'Red']);
  choice.labels.options![choice.definitions[0]!.id] = 'Changed';
  assert.equal(retained.productionChoices.labels.options.thread, 'Thread colour');
});

test('opening reads no product, and a product chosen twice is read once', async () => {
  const f = fixture();
  const reads: string[] = [];
  const ports = createSelectedProductCopyPorts({
    ...f,
    request: async (path, init) => {
      reads.push(path);
      return f.request(path, init);
    },
  });
  await ports.load(new AbortController().signal);
  assert.deepEqual(reads, ['/api/admin/preferences']);
  const snapshots = await ports.hydrate([targetId, targetId], new AbortController().signal);
  assert.equal(snapshots.length, 1);
  assert.equal(reads.length, 2);
  assert.equal(f.writes.length, 0);
});

test('unavailable selected snapshots stay explicit and cancellation cannot admit late snapshots', async () => {
  const f = fixture();
  const ports = createSelectedProductCopyPorts({
    ...f,
    request: async (path, init) => {
      if (path.endsWith('/config')) throw new Error('Unavailable');
      return f.request(path, init);
    },
  });
  await ports.load(new AbortController().signal);
  assert.deepEqual(await ports.hydrate([targetId], new AbortController().signal), [{ id: targetId, product: null }]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(ports.hydrate([targetId], controller.signal));
  assert.equal(f.writes.length, 0);
});

test('hydration retains concurrency four and does not admit a cancelled late response', async () => {
  const f = fixture();
  let active = 0,
    peak = 0;
  const ports = createSelectedProductCopyPorts({
    ...f,
    request: async (path, init) => {
      if (path.endsWith('/config')) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active--;
      }
      return f.request(path, init);
    },
  });
  await ports.load(new AbortController().signal);
  await ports.hydrate(
    Array.from({ length: 8 }, (_, i) => `gid://shopify/Product/${111 + i}`),
    new AbortController().signal,
  );
  assert.equal(peak, 4);
  const controller = new AbortController();
  const pending = ports.hydrate([targetId], controller.signal);
  controller.abort();
  await assert.rejects(pending);
  assert.equal(f.writes.length, 0);
});

test('fresh authority loss refuses saving a reviewed target without replacing write identity', async () => {
  const f = fixture();
  let changed = false;
  const ports = createSelectedProductCopyPorts({
    ...f,
    request: async (path, init) => {
      if (changed && path === '/api/admin/preferences') return { ...authority, authority: 'b'.repeat(64) };
      return f.request(path, init);
    },
  });
  await ports.load(new AbortController().signal);
  const [snapshot] = await ports.hydrate([targetId], new AbortController().signal);
  assert.ok(snapshot?.product);
  changed = true;
  await assert.rejects(ports.save(prepare(snapshot.product), intent, {}), /authority changed/);
  assert.equal(f.writes.length, 0);
});

test('a removed setup that was published before can be copied to, one still in effect can’t', async () => {
  const { selectedSetup: _, ...rest } = base;
  const front = { id: 'front', variantImages: [], placements: [] };
  const blank = { ...rest, geometry: { version: 'm5-geometry-v1', views: [front], steps: [] } };
  for (const [draft, inEffect, ready] of [
    [blank, false, true],
    [blank, true, false],
    [base, false, false],
  ] as const) {
    const f = fixture();
    const ports = createSelectedProductCopyPorts({
      ...f,
      request: async (path, init) => {
        const value = await f.request(path, init);
        if (init?.method || !path.endsWith('/config')) return value;
        const view = structuredClone(value) as { config: { draft: unknown; publication: object } };
        view.config.draft = draft;
        Object.assign(view.config.publication, { revisionId: 'earlier', ...(inEffect ? { inEffect } : {}) });
        return view;
      },
    });
    await ports.load(new AbortController().signal);
    const [snapshot] = await ports.hydrate([targetId], new AbortController().signal);
    assert.ok(snapshot?.product);
    assert.equal(ports.inspect(snapshot.product).readiness, ready ? 'ready' : 'configured');
    if (ready) await ports.save(prepare(snapshot.product), intent, {});
    else await assert.rejects(ports.save(prepare(snapshot.product), intent, {}), /already configured/);
    assert.equal(f.writes.length, ready ? 1 : 0);
  }
});

test('demo hydration and inspection use saved or example state exactly once', async (t) => {
  const memory = new Map<string, string>([['insignia-placement-example', 'copy-ready']]);
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
    removeItem: (key: string) => {
      memory.delete(key);
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const id = 'gid://shopify/Product/15468473450880';
  const original = { ...source, id };
  t.mock.method(globalThis, 'fetch', async () => Response.json([original]));
  const ports = createDemoPlacementSetupCopyPorts();
  const readiness = async () => {
    await ports.load(new AbortController().signal);
    const [snapshot] = await ports.hydrate([id], new AbortController().signal);
    assert.ok(snapshot?.product);
    return ports.inspect(snapshot.product).readiness;
  };
  assert.equal(await readiness(), 'ready');
  const saved = { ...original, views: original.views.map((view) => ({ ...view, id: 'saved-front' })) };
  await ports.save(saved, intent, {});
  assert.equal(await readiness(), 'configured');
  const [snapshot] = await ports.hydrate([id], new AbortController().signal);
  assert.equal(snapshot?.product?.views[0]?.id, 'saved-front');
  memory.set('insignia-placement-example', 'many-methods');
  const many = createDemoPlacementSetupCopyPorts();
  await many.load(new AbortController().signal);
  const [expanded] = await many.hydrate([id], new AbortController().signal);
  assert.ok(expanded?.product);
  assert.ok(expanded.product.methods.length > original.methods.length);
  const reviewed = many.inspect(expanded.product);
  assert.equal(reviewed.readiness, 'configured');
  assert.equal(reviewed.product.methods.length, expanded.product.methods.length);
});

test('cancelled hydration drains dispatched siblings and cannot replace a later review snapshot', async () => {
  const f = fixture();
  let entered = 0;
  let started!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const releases: (() => void)[] = [];
  const gates = Array.from(
    { length: 2 },
    () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      }),
  );
  const ports = createSelectedProductCopyPorts({
    ...f,
    request: async (path, init) => {
      if (path.endsWith('/config') && entered < 2) {
        const gate = gates[entered++];
        if (entered === 2) started();
        await gate;
      }
      return f.request(path, init);
    },
  });
  await ports.load(new AbortController().signal);
  const controller = new AbortController();
  let settled = false;
  const pending = ports.hydrate([targetId, source.id], controller.signal).finally(() => {
    settled = true;
  });
  pending.catch(() => {});
  try {
    await bothStarted;
    controller.abort();
    const [releaseFirst, releaseSecond] = releases;
    assert.ok(releaseFirst && releaseSecond);
    releaseFirst();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'The cancelled owner must drain its other dispatched snapshot');
    releaseSecond();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(ports.inspect({ ...source, id: targetId }).readiness, 'unavailable');
    const [retry] = await ports.hydrate([targetId], new AbortController().signal);
    assert.ok(retry?.product);
    assert.equal(ports.inspect(retry.product).readiness, 'ready');
    assert.equal(f.writes.length, 0);
  } finally {
    controller.abort();
    for (const release of releases) release();
    await Promise.allSettled([pending]);
  }
});
