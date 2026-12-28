import assert from 'node:assert/strict';
import { test } from 'node:test';
import { customerPreviewReadiness, previewInStore } from '../../src/placement/placement-customer-preview.mts';

const methodId = 'cc756ade-f50a-4f5c-94b7-fd320a7a75e6';
const imageUrl = 'https://cdn.shopify.com/synthetic/shirt-front.jpg';
const wit = '[["colour","Wit"]]';

function view(id: string, name: string, image: string) {
  return {
    id,
    name,
    imageUrl: image,
    imageWidth: 1000,
    imageHeight: 1000,
    placements: [
      {
        id: `${id}-print`,
        name: `${name} print`,
        rect: { centerX: 0.5, centerY: 0.4, width: 0.2, height: 0.15 },
        widthCm: '18',
        heightCm: '15',
        methodIds: [methodId],
        logoLaterAllowed: true,
        customPlacementAllowed: false,
        sizes: [{ id: 'small', name: 'Small', widthPercent: '50', prices: {} }],
      },
    ],
  };
}

function partiallyAssigned() {
  return {
    id: 'gid://shopify/Product/111',
    title: 'Shirt',
    images: [{ id: 'image_1', url: imageUrl, width: 1000, height: 1000, alt: 'Front' }],
    methods: [{ id: methodId, name: 'Printing', explanation: '', pricing: 'fixed', amount: '3.50' }],
    views: [view('front', 'Front', ''), view('back', 'Back', '')],
    variantPhotos: {
      options: [{ id: 'colour', name: 'Colour', values: [{ id: 'Wit', label: 'Wit' }] }],
      variants: [{ id: 'gid://shopify/ProductVariant/1', optionValues: { colour: 'Wit' } }],
      groupingOptionIds: ['colour'],
      assignments: [{ groupKey: wit, viewId: 'front', imageId: 'image_1' }],
    },
  };
}

test('a selected appearance missing a placement view image asks for that view image, not another appearance (#505)', () => {
  assert.deepEqual(customerPreviewReadiness(partiallyAssigned() as never, { appearanceGroupKey: wit }), {
    ready: false,
    reason: 'images-for-placement-views-required',
  });
});

test('without a selected appearance, assigned variant photos still ask for an appearance', () => {
  assert.deepEqual(customerPreviewReadiness(partiallyAssigned() as never), {
    ready: false,
    reason: 'assigned-images-required',
  });
});

test('once every placement view of the selected appearance has an image, the preview is ready', () => {
  const product = partiallyAssigned();
  product.variantPhotos.assignments.push({ groupKey: wit, viewId: 'back', imageId: 'image_1' });
  assert.deepEqual(customerPreviewReadiness(product as never, { appearanceGroupKey: wit }), { ready: true });
});

test('a movement area that ends outside an appearance’s photo stops the preview at once, unless customers can’t move', async () => {
  const product = partiallyAssigned();
  const [front] = product.views;
  const [print] = front?.placements ?? [];
  assert(front && print);
  Object.assign(print, {
    customPlacementAllowed: true,
    movementRect: { centerX: 0.5, centerY: 0.4, width: 0.6, height: 0.3 },
  });
  Object.assign(product, { views: [front] });
  Object.assign(product.variantPhotos.assignments[0] ?? {}, {
    placementRects: { [print.id]: { centerX: 0.2, centerY: 0.4, width: 0.2, height: 0.15 } },
  });
  const options = { appearanceGroupKey: wit };
  const stopped = await press({ product, options });
  assert.deepEqual(stopped.failures, ['areas-outside-image']);
  assert.equal(stopped.opened, 0);
  print.customPlacementAllowed = false;
  const { failures, posted, say } = await press({ product, options });
  say('insignia:draft-preview:ready');
  assert.deepEqual(failures, []);
  assert.doesNotMatch(JSON.stringify(posted[0]?.message), /movementRect/);
  say('insignia:draft-preview:opened');
});

async function press(input: {
  live?: boolean;
  pages?: { onlineStoreUrl: string | null; onlineStorePreviewUrl: string | null };
  embed?: 'active' | 'available';
  product?: object;
  options?: object;
  blocked?: 'null' | 'closed' | 'error';
  status?: string;
  hold?: Promise<void>;
}) {
  const failures: string[] = [];
  const reports: { name: string; properties: unknown }[] = [];
  Object.assign(globalThis, {
    document: { documentElement: { dataset: { usageScreen: 'configuration' } } },
    fetch: async (_path: string, init: { body: string }) => void reports.push(JSON.parse(init.body)),
  });
  const listeners = new Set<(event: unknown) => void>();
  const posted: { message: Record<string, unknown>; origin: string }[] = [];
  let closed = false;
  let opened = 0;
  const tab = {
    opener: 'admin' as unknown,
    address: '',
    location: { replace: (url: URL | string) => (tab.address = String(url)) },
    get closed() {
      return closed;
    },
    close: () => (closed = true),
    postMessage: (message: Record<string, unknown>, origin: string) => posted.push({ message, origin }),
  };
  const embed = {
    type: 'theme_app_extension',
    activations: [
      {
        handle: 'cart-repair',
        target: 'body',
        status: input.embed ?? 'active',
        activations:
          input.embed === 'available' ? [] : [{ target: 'theme', themeId: 'gid://shopify/OnlineStoreTheme/1' }],
      },
    ],
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      shopify: { app: { extensions: async () => [embed] }, idToken: async () => 'token' },
      open: () => {
        opened++;
        if (input.blocked === 'error') throw new Error('Not supported here');
        if (input.blocked === 'closed') closed = true;
        return input.blocked === 'null' ? null : tab;
      },
      addEventListener: (_type: string, listener: (event: unknown) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: unknown) => void) => listeners.delete(listener),
    },
  });
  const uploaded = 'blob:https://app.example.test/1';
  const file = new Blob(['photo'], { type: 'image/png' });
  previewInStore({
    draft: {
      product: (input.product ?? {
        ...partiallyAssigned(),
        variantPhotos: undefined,
        views: [view('front', 'Front', uploaded)],
      }) as never,
      live: input.live ?? false,
      photo: (url) => (url === uploaded ? file : undefined),
    },
    read: async () => {
      await input.hold;
      return {
        product: {
          status: input.status ?? 'ACTIVE',
          ...(input.pages ?? {
            onlineStoreUrl: 'https://shirts.example.test/products/shirt?view=a',
            onlineStorePreviewUrl: 'https://preview.example.test/products_preview?preview_key=1',
          }),
        },
        config: { publication: { activeRevisionId: 'revision' } },
      } as never;
    },
    t: ((key: string, values?: object) => [key.split('.').at(-1), values]) as never,
    onError: (reason) => failures.push(reason),
    options: input.options,
  });
  await new Promise((resolve) => setImmediate(resolve));
  return {
    tab,
    failures,
    reports: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return reports.map(({ name, properties }) => [name, properties]);
    },
    posted,
    opened,
    listeners,
    say: (type: string, source: unknown = tab, origin = 'https://shirts.example.test') => {
      for (const listener of listeners) listener({ source, origin, data: { type } });
    },
  };
}

test('a live setup opens its own product page, without a link back to the admin', async () => {
  const { tab, listeners, failures } = await press({ live: true });
  assert.equal(tab.address, 'https://shirts.example.test/products/shirt?view=a#insignia-preview');
  assert.equal(tab.opener, null);
  assert.equal(listeners.size, 0);
  assert.deepEqual(failures, []);
});

test('a draft goes once, without its prices, to the tab that was opened and nobody else', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tab, say, posted, listeners, failures } = await press({});
  assert.equal(tab.address, 'https://shirts.example.test/products/shirt?view=a#insignia-preview');
  say('insignia:draft-preview:ready', {});
  say('insignia:draft-preview:ready', tab, 'http://shirts.example.test');
  assert.equal(posted.length, 0);
  say('insignia:draft-preview:ready');
  say('insignia:draft-preview:ready');
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.origin, 'https://shirts.example.test');
  assert.doesNotMatch(JSON.stringify(posted[0]?.message), /3\.50/);
  assert.equal((posted[0]?.message.photos as unknown[] | undefined)?.length, 1);
  say('insignia:draft-preview:opened');
  assert.equal(listeners.size, 0);
  t.mock.timers.tick(60_000);
  assert.deepEqual(failures, []);
});

test('the notice counts the placements only when an unfinished one is left out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const product = { ...partiallyAssigned(), variantPhotos: undefined, views: [view('front', 'Front', imageUrl)] };
  const [front] = product.views;
  const [print] = front?.placements ?? [];
  assert(front && print);
  const typed = { ...print, sizes: [{ id: 'small', name: 'Small', widthPercent: '62,5', prices: {} }] };
  const message = async (placements: (typeof print)[]) => {
    const { say, posted } = await press({ product: { ...product, views: [{ ...front, placements }] } });
    say('insignia:draft-preview:ready');
    return posted[0]?.message as { notice: unknown; product: typeof product };
  };
  const complete = await message([typed]);
  assert.deepEqual(complete.notice, ['notice', undefined]);
  assert.equal(complete.product.views[0]?.placements[0]?.sizes[0]?.widthPercent, '62.5');
  const { notice } = await message([typed, { ...print, id: 'sleeve', name: '' }]);
  assert.deepEqual(notice, ['noticeWithPlacements', { shown: '1', total: '2' }]);
  for (const size of [{ widthPercent: '50.' }, { widthPercent: '50', heightPercent: '.5' }]) {
    const unread = { ...print, id: 'back', sizes: [{ id: 'small', name: 'Small', prices: {}, ...size }] };
    const { notice, product } = await message([typed, unread]);
    assert.deepEqual(notice, ['noticeWithPlacements', { shown: '1', total: '2' }]);
    assert.ok(Object.values(product.views[0]?.placements[1]?.sizes[0] ?? {}).includes(''));
  }
});

test('a store page that never opens the draft is given up after ten seconds and stays open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tab, failures, listeners } = await press({});
  t.mock.timers.tick(10_000);
  assert.deepEqual(failures, ['preview-not-started']);
  assert.equal(tab.closed, false);
  assert.equal(listeners.size, 0);
});

test('a product that is not on the Online Store uses Shopify’s preview page, always with the draft', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const preview = 'https://preview.example.test/products_preview?preview_key=1';
  const { tab } = await press({ live: true, pages: { onlineStoreUrl: null, onlineStorePreviewUrl: preview } });
  assert.equal(tab.address, `${preview}#insignia-preview`);
});

test('shoppers can’t open the page of a draft or archived product, so it is never the preview', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const status of ['DRAFT', 'ARCHIVED']) {
    const { tab } = await press({ live: true, status });
    assert.equal(tab.address, 'https://preview.example.test/products_preview?preview_key=1#insignia-preview');
  }
  const { tab } = await press({ live: true, status: 'UNLISTED' });
  assert.equal(tab.address, 'https://shirts.example.test/products/shirt?view=a#insignia-preview');
  assert.equal(tab.opener, null);
});

test('a second press replaces the first, which then reports nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = await press({});
  let release = () => {};
  const loading = await press({ hold: new Promise((resolve) => (release = resolve)) });
  const last = await press({});
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([loading.tab.closed, loading.tab.address], [true, '']);
  last.say('insignia:draft-preview:ready');
  last.say('insignia:draft-preview:opened');
  t.mock.timers.tick(60_000);
  assert.deepEqual([waiting.failures, loading.failures, last.failures], [[], [], []]);
  assert.equal(last.posted.length, 1);
});

test('what stops a preview is said, and no empty tab stays behind', async () => {
  const nowhere = await press({ pages: { onlineStoreUrl: null, onlineStorePreviewUrl: null } });
  assert.deepEqual([nowhere.failures, nowhere.tab.closed], [['no-store-page'], true]);
  const off = await press({ live: true, embed: 'available' });
  assert.deepEqual([off.failures, off.tab.closed, off.tab.address], [['theme-off'], true, '']);
  const unfinished = await press({ product: partiallyAssigned() });
  assert.deepEqual([unfinished.failures, unfinished.opened], [['assigned-images-required'], 0]);
  for (const blocked of ['null', 'closed', 'error'] as const)
    assert.deepEqual((await press({ blocked })).failures, ['preview-open-failed']);
});

test('usage counts each press once, by how it ended', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = await press({ live: true });
  assert.deepEqual(await live.reports(), [['store_preview_opened', { draft: false }]]);
  const draft = await press({});
  draft.say('insignia:draft-preview:ready');
  assert.deepEqual(await draft.reports(), [], 'not shown yet');
  draft.say('insignia:draft-preview:opened');
  draft.say('insignia:draft-preview:opened');
  t.mock.timers.tick(10_000);
  assert.deepEqual(await draft.reports(), [['store_preview_opened', { draft: true }]]);
  const failed = await press({});
  t.mock.timers.tick(10_000);
  assert.deepEqual(await failed.reports(), [['store_preview_failed', { reason: 'preview-not-started' }]]);
});
