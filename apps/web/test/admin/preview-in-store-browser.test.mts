import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import type { Page } from 'playwright';
import { draft, fixture, imageUrl, product } from './support/selected-browser.mts';

type DraftMessage = {
  notice: string;
  product: { views: { imageUrl: string; placements: { name: string }[] }[] };
  photos: { url: string; file: Blob }[];
};
type Store = { draft?: DraftMessage };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);

/** A store page that asks for the draft like the theme extension does; its own browser test opens the Designer with it. */
async function openStore(page: Page) {
  await page.context().route('https://hoodies.example.test/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><h1>Hoodie</h1><script>if(location.hash==='#insignia-preview'){addEventListener('message',(event)=>{window.draft=event.data;opener.postMessage({type:'insignia:draft-preview:opened'},event.origin)});opener.postMessage({type:'insignia:draft-preview:ready'},'*')}</script>`,
    }),
  );
}
/** Presses the button (Shopify draws the editor's own in its title bar) and returns the tab it opens. */
async function press(page: Page) {
  const opened = page.waitForEvent('popup');
  await page.locator('s-button', { hasText: 'Preview in store' }).first().dispatchEvent('click');
  return opened;
}
async function received(tab: Page) {
  await tab.waitForFunction(() => (window as Store).draft);
  return tab.evaluate(async () => {
    const { notice, product, photos } = (window as Store).draft as DraftMessage;
    return { notice, view: product.views[0], files: await Promise.all(photos.map((photo) => photo.file.size)) };
  });
}

test('the editor previews the draft as it is on screen, unsaved changes included', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t);
  await openStore(f.page);
  await f.open();
  await f.page.getByRole('textbox', { name: /^Placement name/ }).fill('Not saved yet');
  const tab = await press(f.page);
  const draft = await received(tab);
  assert.equal(draft.view?.placements[0]?.name, 'Not saved yet');
  assert.equal(draft.notice, 'Preview of your draft. It can’t be ordered.');
  assert.equal(f.mutations.length, 0);
});

test('with Insignia off in the theme, the editor says so and leads to the setting', { timeout: 40_000 }, async (t) => {
  const f = await fixture(t);
  await openStore(f.page);
  await f.open();
  await f.page.evaluate(() => {
    Object.assign(window.shopify ?? {}, {
      app: {
        extensions: async () => [
          {
            type: 'theme_app_extension',
            activations: [{ handle: 'cart-repair', target: 'body', status: 'available', activations: [] }],
          },
        ],
      },
    });
  });
  const tab = await press(f.page);
  if (!tab.isClosed()) await tab.waitForEvent('close');
  const banner = f.page.locator('.placement-notice s-banner');
  await banner.getByText('Turn on Insignia in your theme to preview it in your store.').waitFor();
  assert.equal(
    await banner.locator('s-link', { hasText: 'Storefront setup' }).getAttribute('href'),
    '/admin/settings/storefront',
  );
});

test('the Products page previews a saved draft with its uploaded photo, and the live page of a published product', {
  timeout: 40_000,
}, async (t) => {
  // The uploads are in storage, another origin than the app: only the page's own policy lets it read them.
  const storage = 'https://artwork.example.test';
  const f = await fixture(t, { billing: {} });
  await openStore(f.page);
  const id = 'upload_11111111-1111-4111-8111-111111111111';
  const url = `${f.base}/api/admin/products/111/media/${id}`;
  const view = JSON.parse(
    JSON.stringify(f.view()).replaceAll('product_111', id).replaceAll(String(product.imageUrl), url),
  );
  let live = false;
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.fulfill({
      json: live
        ? {
            ...view,
            config: {
              ...view.config,
              publishedSetup: view.config.draft.selectedSetup,
              publication: { ...view.config.publication, activeRevisionId: 'revision' },
            },
          }
        : view,
    }),
  );
  let photoReads = 0;
  await f.page.route('**/api/admin/products/111/media?*', (route) => {
    photoReads++;
    return route.fulfill({
      json: {
        media: [
          {
            image: { id, url, width: 1000, height: 1000, alt: '' },
            previewUrl: `${storage}/uploaded.png`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      },
    });
  });
  await f.page.route('**/uploaded.png', (route) =>
    route.fulfill({ body: png, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [product], nextCursor: null } }),
  );
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('checkbox', { name: `Select ${product.title}`, exact: true }).check();
  const tab = await press(f.page);
  const draft = await received(tab);
  assert.match(draft.view?.imageUrl ?? '', /^blob:/);
  assert.deepEqual(draft.files, [png.length]);

  live = true;
  photoReads = 0;
  const page = await press(f.page);
  await page.waitForURL('https://hoodies.example.test/products/hoodie');
  assert.equal(await page.evaluate(() => window.opener), null);
  assert.equal(photoReads, 0, 'the live page needs no photos from the admin');
});

test('a draft whose uploaded photo is no longer stored asks for an image, from the editor and the Products page', {
  timeout: 40_000,
}, async (t) => {
  const id = 'upload_11111111-1111-4111-8111-111111111111';
  const value = JSON.parse(
    JSON.stringify(draft)
      .replaceAll('product_111', id)
      .replaceAll(imageUrl, `https://app.example/api/admin/products/111/media/${id}`),
  );
  const f = await fixture(t, { billing: {}, initialDraft: MerchantDraftSchema.parse(value) });
  await openStore(f.page);
  await f.page.route('**/api/admin/products/111/media?*', (route) => route.fulfill({ json: { media: [] } }));
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [product], nextCursor: null } }),
  );
  const asked = 'Add a product image before you preview.';
  const tabs: Page[] = [];
  f.page.on('popup', (tab) => tabs.push(tab));
  const button = f.page.locator('s-button', { hasText: 'Preview in store' }).first();

  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.locator('s-banner[data-uploaded-photo-gone]').waitFor();
  await button.dispatchEvent('click');
  await f.page.locator('.placement-notice s-banner').getByText(asked).waitFor();
  assert.equal(tabs.length, 0, 'the editor knows it before it opens a tab');

  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('checkbox', { name: `Select ${product.title}`, exact: true }).check();
  await button.dispatchEvent('click');
  await f.page.getByRole('status').getByText(asked).waitFor();
  assert.deepEqual(
    tabs.map((tab) => tab.isClosed()),
    [true],
  );
});

test('a product without a view says in the editor and on the Products page what the preview needs', {
  timeout: 40_000,
}, async (t) => {
  const { selectedSetup, labels: _labels, ...rest } = draft;
  const value = { ...rest, methods: [], placements: [], pricingRules: [] };
  value.geometry = {
    version: 'm5-geometry-v1',
    views: [{ id: 'front', variantImages: [], placements: [] }],
    steps: [],
  };
  assert.ok(selectedSetup);
  const f = await fixture(t, { billing: {}, initialDraft: MerchantDraftSchema.parse(value) });
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [product], nextCursor: null } }),
  );
  const asked = 'Add a product view before you preview.';
  const button = f.page.locator('s-button', { hasText: 'Preview in store' }).first();
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.locator('.placement-start').waitFor();
  for (const width of [1280, 1000, 390]) {
    await f.page.setViewportSize({ width, height: 800 });
    await button.dispatchEvent('click');
    await f.page.locator('.placement-start s-banner').getByText(asked).waitFor();
  }
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('checkbox', { name: `Select ${product.title}`, exact: true }).check();
  await button.dispatchEvent('click');
  await f.page.getByRole('status').getByText(asked).waitFor();
});
