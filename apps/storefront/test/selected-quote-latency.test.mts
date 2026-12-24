import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesignerQuoteReview } from '../../../frontend/designer/src/quote-review.ts';
import type { CartRequest } from '../../../frontend/designer/src/runtime.ts';
import type { BuyerConfig, DesiredGroup } from '../src/buyer.ts';
import { shirtConfig } from './buyer-configs.mts';
import { createLiveDesignerPorts, designerAlias } from './live-ports.mts';
import { type AjaxItem, fetchBody, requestUrl, v3Carrier } from './support.mts';

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
const proposal = (proposalId: string, hash = 'b'.repeat(64)) => ({
  proposalId,
  hash,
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

/** Every request is logged as `start <route>` / `end <route>`; listed routes wait for their gate. */
function fixture(options: {
  held?: Record<string, ReturnType<typeof gate>>;
  /** What the server answers for the product now; a response is its refusal. */
  config?: BuyerConfig | Response;
  source?: BuyerConfig;
  saveStatus?: number;
  /** The owned groups the server reads from the cart's customized lines. */
  cartGroups?: DesiredGroup[];
  /** The server's configuration of another product. */
  otherConfig?: BuyerConfig;
}) {
  const log: string[] = [];
  const aborted: string[] = [];
  const values = new Map<string, string>();
  const items: AjaxItem[] = [];
  const attributes: Record<string, string> = {};
  const reviews: DesignerQuoteReview[] = [];
  const unavailable: unknown[] = [];
  const priceRefreshes: BuyerConfig[] = [];
  /** Per price refresh: whether the Designer has to follow a newer publication. */
  const followed: boolean[] = [];
  let failCartRead = false;
  let proposals = 0;
  let proposedGroups: DesiredGroup[] = [];
  function route(path: string, method: string) {
    const preview = /\/guest\/([^/]+)\/preview$/.exec(path)?.[1];
    if (preview) return preview;
    return path.endsWith('/sessions')
      ? 'sessions'
      : path.endsWith('/config')
        ? 'config'
        : /\/designs\/[^/]+$/.test(path)
          ? 'designs'
          : path.endsWith('/quote-proposals')
            ? 'quote-proposals'
            : path.endsWith('/accept')
              ? 'accept'
              : path.endsWith('/confirm')
                ? 'confirm'
                : path.endsWith('/cart-state')
                  ? 'cart-state'
                  : `${method === 'POST' ? 'write' : 'read'} ${path.split('/').at(-1)}`;
  }
  const live = createLiveDesignerPorts({
    source: options.source ?? shirtConfig,
    productId: '111',
    proxyBase: '/apps/insignia',
    cartRoot: '/',
    country: 'US',
    marketId: '42',
    locale: 'en',
    storeName: 'Store',
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) },
    onReview: (review) => reviews.push(review),
    onUnavailable: (error) => unavailable.push(error),
    onPriceRefresh: (next, request) => {
      priceRefreshes.push(next);
      followed.push(!request);
    },
    fetchImpl: async (url, init = {}) => {
      const path = new URL(requestUrl(url), 'https://fixture.test').pathname;
      const name = route(path, init.method ?? 'GET');
      log.push(`start ${name}`);
      init.signal?.addEventListener('abort', () => aborted.push(name), { once: true });
      const held = options.held?.[name];
      if (held) await held.opened;
      init.signal?.throwIfAborted();
      log.push(`end ${name}`);
      if (name === 'sessions')
        return Response.json({
          capability: 'abc.def',
          sessionId: '11111111-1111-4111-8111-111111111111',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
      if (name === 'config' && options.otherConfig && !requestUrl(url).includes('productId=111'))
        return Response.json(options.otherConfig);
      if (name === 'config')
        return options.config instanceof Response
          ? options.config.clone()
          : Response.json(options.config ?? shirtConfig);
      if (path.endsWith('/preview')) {
        assert.equal(JSON.parse(String(init.body)).capability, 'abc.def');
        if (name.endsWith('000002')) return Response.json({ error: 'expired' }, { status: 410 });
        return Response.json({
          url: `https://example.test/${name}.png`,
          width: 100,
          height: 100,
          expiresAt: name.endsWith('000003') ? 'invalid expiry' : new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (name === 'cart-state')
        return Response.json({
          groups: options.cartGroups ?? [],
          labels: {},
          quoteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          repairRequired: false,
        });
      if (name === 'designs') {
        if (options.saveStatus) return Response.json({ error: 'conflict' }, { status: options.saveStatus });
        return Response.json({ id: path.split('/').at(-1), version: 1, value: JSON.parse(String(init.body)).group });
      }
      if (name === 'quote-proposals') {
        proposedGroups = JSON.parse(String(init.body)).groups;
        // Like the server's, the hash changes with the publication.
        const hash = proposedGroups[0]?.configRevisionId === 'republished' ? 'c'.repeat(64) : undefined;
        const quoted = proposal(`11111111-1111-4111-8111-${String(++proposals).padStart(12, '0')}`, hash);
        const [amounts] = quoted.groups;
        return Response.json(
          options.cartGroups
            ? {
                ...quoted,
                groups: proposedGroups.map((selection, index) => ({
                  ...amounts,
                  productId: selection.productId,
                  canonicalIdentitySha256: `${index}`.repeat(64),
                  selection,
                })),
              }
            : quoted,
        );
      }
      if (name === 'accept')
        return Response.json({
          quoteId: '33333333-3333-4333-8333-333333333333',
          setId: '44444444-4444-4444-8444-444444444444',
          validThroughDay: 30000,
          applicationId: '22222222-2222-4222-8222-222222222222',
          buckets: [{ variantId: '101', quantity: 1, properties: { _insignia_line_v3: v3Carrier('101', 2) } }],
          desired: proposedGroups,
        });
      if (name === 'confirm') return Response.json({ id: '22222222-2222-4222-8222-222222222222', status: 'APPLIED' });
      if (name === 'read cart.js' && failCartRead) return Response.json({ error: 'down' }, { status: 503 });
      const body = fetchBody(init);
      if (name === 'write update.js' && body.attributes) Object.assign(attributes, body.attributes);
      if (name === 'write add.js')
        for (const item of body.items ?? [])
          items.push({
            key: `line-${items.length}`,
            variant_id: item.id,
            quantity: item.quantity,
            properties: item.properties,
          });
      return Response.json({ items, attributes, currency: 'USD' });
    },
  });
  const events: string[] = [];
  const request: CartRequest = {
    requestId: 'request',
    idempotencyKey: 'attempt-key',
    operation: 'added',
    artworks: [],
    signal: new AbortController().signal,
    onPreparing: () => events.push('preparing'),
    onMutating: () => events.push('mutating'),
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
    events,
    log,
    aborted,
    reviews,
    unavailable,
    priceRefreshes,
    followed,
    items,
    /** The groups the last proposal priced. */
    get proposedGroups() {
      return proposedGroups;
    },
    failCartReads() {
      failCartRead = true;
    },
  };
}
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition(), 'condition not reached');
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

test('the proposal starts before the fresh config read resolves and the quote is presented only after both', async () => {
  const config = gate();
  const app = fixture({ held: { config } });
  let settled = false;
  const preparing = app.live.ports.review!.prepare(app.request).finally(() => {
    settled = true;
  });
  await until(() => app.log.includes('end quote-proposals'));
  assert.equal(app.log.includes('end config'), false, 'the proposal did not wait for config');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, 'presentation still waits for the fresh config');
  assert.equal(
    app.reviews.some((review) => review.totalMinor !== undefined),
    false,
  );
  config.open();
  await preparing;
  assert.equal(app.priceRefreshes.length, 1);
  assert.equal(app.reviews.at(-1)?.totalMinor, '1500');
});

test('the draft save runs concurrently with the proposal and a failed save never blocks the quote (#337)', async () => {
  const designs = gate();
  const app = fixture({ held: { designs } });
  const preparing = app.live.ports.review!.prepare(app.request);
  await until(() => app.log.includes('end quote-proposals'));
  assert.equal(app.log.includes('end designs'), false, 'the proposal did not wait for the draft save');
  designs.open();
  await preparing;
  assert.equal(app.reviews.at(-1)?.totalMinor, '1500');

  // The draft only lets the buyer reopen the design later; the proposal never reads it.
  const failing = fixture({ saveStatus: 500 });
  await failing.live.ports.review!.prepare(failing.request);
  assert.equal(failing.reviews.at(-1)?.totalMinor, '1500', 'the quote is presented although the draft was not saved');
});

const republished: BuyerConfig = { ...shirtConfig, revisionId: 'republished', contentHash: 'f'.repeat(64) };

test('a changed publication found by the fresh config takes precedence over an in-flight proposal', async () => {
  const proposals = gate();
  const config = gate();
  const app = fixture({ held: { 'quote-proposals': proposals, config }, config: republished });
  const preparing = app.live.ports.review!.prepare(app.request);
  await until(() => app.log.includes('start quote-proposals'));
  config.open();
  await until(() => app.aborted.includes('quote-proposals'));
  proposals.open();
  await preparing;
  assert.deepEqual(app.followed, [true, false], 'the Designer follows the product once');
  assert.deepEqual(
    app.proposedGroups.map((group) => [group.configRevisionId, group.revisionContentHash]),
    [[republished.revisionId, republished.contentHash]],
    'only the current publication is priced',
  );
  assert.equal(app.reviews.at(-1)?.totalMinor, '1500');
  assert.equal(app.log.filter((entry) => entry === 'end quote-proposals').length, 1, 'no price of the old publication');
});

test('Add after a republish never sells the earlier publication: the shopper sees the new price and presses again', async () => {
  const options: Parameters<typeof fixture>[0] = {};
  const app = fixture(options);
  await app.live.ports.review!.prepare(app.request);
  // The shown price is over at the press, and the product was published again meanwhile.
  options.config = republished;
  const clock = Date.now;
  Date.now = () => clock() + 400_000;
  try {
    await assert.rejects(app.live.ports.cart.commit(app.request), { reviewRequired: true });
  } finally {
    Date.now = clock;
  }
  assert.ok(!app.log.includes('start accept'));
  assert.equal(app.items.length, 0);
  assert.deepEqual(app.followed.at(1), true);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal(Object(receipt).kind, 'applied');
  assert.equal(app.proposedGroups[0]?.configRevisionId, 'republished');
  assert.equal(app.items.length, 1);
});

test('a design with a choice the product no longer offers is never priced or swapped for another', async () => {
  const app = fixture({
    config: {
      ...republished,
      methods: [{ id: 'embroidery', label: 'Embroidery' }],
      placements: [{ ...shirtConfig.placements[0]!, allowedMethodIds: ['embroidery'] }],
      decorationPrices: [{ placementId: 'front', methodId: 'embroidery', stepId: 'small', minor: '500' }],
    },
  });
  await assert.rejects(app.live.ports.review!.prepare(app.request));
  assert.deepEqual(app.followed, [true], 'the Designer still follows, and shows the empty place');
  assert.equal(
    app.reviews.some((review) => review.totalMinor !== undefined),
    false,
  );
  assert.deepEqual(app.unavailable, []);
});

test('a product that can’t be customized anymore says so; a failed read changes nothing', async () => {
  for (const code of ['NOT_FOUND', 'PRODUCT_UNAVAILABLE']) {
    const off = fixture({ config: Response.json({ code }, { status: 404 }) });
    await assert.rejects(off.live.ports.review!.prepare(off.request), { code });
    assert.equal(off.unavailable.length, 1, code);
  }
  const empty = fixture({ config: { ...republished, methods: [], placements: [], decorationPrices: [] } });
  await assert.rejects(empty.live.ports.review!.prepare(empty.request));
  assert.deepEqual(
    empty.unavailable.map((error) => Object(error).code),
    ['NOT_FOUND'],
  );
  const options: Parameters<typeof fixture>[0] = { config: Response.json({}, { status: 503 }) };
  const down = fixture(options);
  await assert.rejects(down.live.ports.review!.prepare(down.request));
  assert.deepEqual(down.unavailable, []);
  assert.deepEqual(down.followed, []);
  options.config = republished;
  await down.live.ports.review!.prepare(down.request);
  assert.equal(down.reviews.at(-1)?.totalMinor, '1500', 'the same press tries again');
});

test('after a republish an edited cart line still replaces its own line; one removed elsewhere is added as new (#371)', async () => {
  const options: Parameters<typeof fixture>[0] = {};
  const app = fixture(options);
  await app.live.ports.review!.prepare(app.request);
  const group = app.proposedGroups[0];
  assert.ok(group);
  app.live.registerDesign(app.request.design.id, group);
  app.items.push({ key: 'own', variant_id: 101, quantity: 9, properties: { _insignia_line_v3: v3Carrier('101') } });
  // Its quantity changed in the cart too: the one in the Designer is the shopper's choice.
  options.cartGroups = [{ ...group, variants: group.variants.map((variant) => ({ ...variant, quantity: 9 })) }];
  options.config = republished;
  await app.live.ports.review!.prepare({ ...app.request, operation: 'updated' });
  const current = { configRevisionId: 'republished', revisionContentHash: republished.contentHash };
  assert.deepEqual(app.proposedGroups, [{ ...group, ...current }], 'one line, with the quantity of the Designer');
  // Another tab removed this design's line; a different customization is in the cart.
  const sibling: DesiredGroup = {
    ...group,
    design: {
      ...group.design,
      placements: group.design.placements.map((placement) => ({
        ...placement,
        artwork: { kind: 'deferred' as const, intentId: 'sibling' },
      })),
    },
  };
  options.cartGroups = [sibling];
  await app.live.ports.review!.prepare({ ...app.request, operation: 'updated' });
  assert.deepEqual(app.proposedGroups, [
    { ...sibling, ...current },
    { ...group, ...current },
  ]);
});

test('Add on a current prepared quote never reports "Preparing quote"; a failed pre-acceptance read still does', async () => {
  const app = fixture({});
  await app.live.ports.review!.prepare(app.request);
  const receipt = await withWindow(() => app.live.ports.cart.commit(app.request));
  assert.equal(receipt.kind, 'applied');
  assert.equal(app.events.includes('preparing'), false, 'no preparation flash on an already prepared quote');
  assert.equal(app.events[0], 'mutating');

  const failing = fixture({});
  await failing.live.ports.review!.prepare(failing.request);
  failing.failCartReads();
  await assert.rejects(withWindow(() => failing.live.ports.cart.commit(failing.request)));
  assert.deepEqual(failing.events, ['preparing'], 'a failure before issuance stays a preparation failure');
});

test('multi-artwork reopen overlaps at most four preview reads and retains only valid distinct previews', async () => {
  const previews = Array.from({ length: 6 }, (_, i) => ({
    id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${i}`,
    hold: gate(),
  }));
  const [first, ...others] = previews.map(({ id }) => id);
  assert.ok(first);
  const ids = [first, ...others];
  const holds = previews.map(({ hold }) => hold);
  const app = fixture({ held: Object.fromEntries(previews.map(({ id, hold }) => [id, hold])) });
  const loaded = app.live.restoreArtwork({
    productId: shirtConfig.productId,
    configRevisionId: shirtConfig.revisionId,
    revisionContentHash: shirtConfig.contentHash,
    design: {
      placements: [...ids, first].map((revisionId, index) => ({
        placementId: `placement-${index}`,
        methodId: 'print',
        stepId: 'small',
        artwork: { kind: 'revision', revisionId },
      })),
      options: [],
    },
    variants: [],
  });
  const started = () => app.log.filter((entry) => entry.startsWith('start aaaaaaaa-'));
  try {
    await until(() => started().length >= 4);
    assert.deepEqual(
      started(),
      ids.slice(0, 4).map((id) => `start ${id}`),
    );
    for (const hold of holds.slice(0, 4).reverse()) hold.open();
    await until(() => started().length >= 6);
    assert.deepEqual(
      started(),
      ids.map((id) => `start ${id}`),
    );
  } finally {
    for (const hold of holds) hold.open();
    await loaded;
  }
  assert.deepEqual(
    (await loaded).map((asset) => asset.id),
    ids.filter((_, index) => index !== 2 && index !== 3),
  );
});

test('the design totals name no garment for a product without variants (#1167), and still name a real one', async () => {
  for (const [value, detail] of [
    ['Default Title', undefined],
    ['Hardcover', 'X'],
  ] as const) {
    const named: BuyerConfig = {
      ...shirtConfig,
      variants: shirtConfig.variants.map((variant) => ({ ...variant, selectedOptions: [{ name: 'Title', value }] })),
    };
    const app = fixture({ source: named, config: named });
    await app.live.ports.review!.prepare(app.request);
    assert.deepEqual(
      app.reviews[0]?.groups.map((group) => group.detail),
      [detail],
    );
  }
});

test('a product that is in the cart more than once also names its placements, in the review and the cart list', async () => {
  const placement = (id: string, label: string) => ({ ...shirtConfig.placements[0]!, id, label });
  const options = (value: string) => [{ name: 'Color', value }];
  const config: BuyerConfig = {
    ...shirtConfig,
    placements: ['front', 'back', 'left', 'right'].map((id) => placement(id, id[0]!.toUpperCase() + id.slice(1))),
    variants: [{ ...shirtConfig.variants[0]!, label: 'Ice', selectedOptions: options('Ice') }],
  };
  const group = (placements: string[], productId = '111', variantId = '101'): DesiredGroup => ({
    productId,
    configRevisionId: config.revisionId,
    revisionContentHash: config.contentHash,
    design: {
      placements: placements.map((placementId, index) => ({
        placementId,
        methodId: 'print',
        stepId: 'small',
        artwork: { kind: 'deferred' as const, intentId: `${productId}-${placementId}-${index}` },
      })),
      options: [],
    },
    variants: [{ variantId, quantity: 2 }],
  });
  const mug: BuyerConfig = {
    ...config,
    productId: '333',
    title: 'Mug',
    placements: [placement('front', ' Handle ')],
    variants: [{ ...shirtConfig.variants[0]!, id: '301' }],
  };
  const details = async (cartGroups: DesiredGroup[], source = config, current = source) => {
    const app = fixture({ source, config: current, cartGroups, otherConfig: mug });
    app.items.push({
      key: 'line',
      variant_id: 101,
      quantity: 2,
      properties: { _insignia_line_v3: v3Carrier('101', 2) },
    });
    const [list] = [await app.live.cartDesigns({ ...(await app.live.observe()) }, group(['front']))];
    await app.live.ports.review!.prepare(app.request);
    return {
      list: list.groups.map(({ detail }) => detail),
      review: app.reviews.at(-1)?.groups.map(({ detail }) => detail),
    };
  };
  // The last row of a review is the open design, on the front.
  assert.deepEqual(await details([group(['back'])]), { list: ['Ice'], review: ['Back · Ice', 'Front · Ice'] });
  assert.deepEqual(
    await details([group(['back', 'front']), group(['right', 'left', 'back', 'front'])]),
    {
      list: ['Front, Back · Ice', 'Front, Back, Left +1 · Ice'],
      review: ['Front, Back · Ice', 'Front, Back, Left +1 · Ice', 'Front · Ice'],
    },
    "in the product's own order, and a long list stays short",
  );
  // Without variants there is only the placement to name.
  assert.deepEqual(await details([group(['front'])], shirtConfig), {
    list: [undefined],
    review: ['Front', 'Front'],
  });
  // Another product: nothing when it is there once.
  assert.deepEqual((await details([group(['front'], '333', '301')])).review, [undefined, 'Ice']);
  assert.deepEqual((await details([group(['front'], '333', '301'), group(['front'], '333', '301')])).review, [
    'Handle',
    'Handle',
    'Ice',
  ]);
  // A renamed placement has its new name and a removed one none, never its ID.
  const renamed = { ...config, placements: [placement('front', 'Chest'), placement('back', 'Back')] };
  assert.deepEqual((await details([group(['back'])], config, renamed)).review, ['Back · Ice', 'Chest · Ice']);
  assert.deepEqual((await details([group(['gone']), group(['gone', 'back'])])).list, ['Ice', 'Back · Ice']);
});
