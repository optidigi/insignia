import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build as bundle } from 'esbuild';
import { type BrowserContext, chromium, type Page } from 'playwright';
import { build } from 'vite';
import type { previewInStore } from '../../../frontend/admin/src/placement/placement-customer-preview.mts';
import config from '../vite.config.ts';
import { required } from './support.mts';

const app = 'https://app.insigniacustomizer.com';
const store = 'https://shirts.example.test';
/** The store's own domain: Shopify sends the visitor there from its other addresses. */
const storeDomain = 'https://www.shirts.example.test';
const productPage = (productId = '111') =>
  `<!doctype html><html lang="en"><body><h1>Shirt</h1><insignia-cart-repair cart-clean page-product-id="${productId}" proxy-base="/apps/insignia" cart-root="/" country="US" market-id="42"></insignia-cart-repair><script defer src="/cdn/insignia-storefront.js"></script></body></html>`;

const uploaded = 'uploaded-photo';
/** Its image was never measured, which is optional. */
const draft = {
  id: 'gid://shopify/Product/111',
  title: 'Shirt <img src=x onerror=alert(1)>',
  images: [{ id: 'upload_1', url: uploaded, width: 1000, height: 1000, alt: '' }],
  methods: [{ id: 'print', name: 'Printing', pricing: 'fixed', amount: '7.31' }],
  views: [
    {
      id: 'front',
      name: 'Front',
      imageUrl: uploaded,
      imageWidth: 1000,
      imageHeight: 1000,
      placements: [
        {
          id: 'chest',
          name: 'Chest',
          rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.2 },
          widthCm: '',
          heightCm: '',
          methodIds: ['print'],
          logoLaterAllowed: false,
          customPlacementAllowed: false,
          sizes: [{ id: 'small', name: 'Small', widthPercent: '100', prices: {} }],
        },
      ],
    },
  ],
};
type Admin = { previewErrors: string[] };

/** The admin's real launcher on the app's origin, and the built storefront script on a store that redirects. */
async function stores(t: { after(fn: () => Promise<void>): void }) {
  const dist = await mkdtemp(join(tmpdir(), 'insignia-draft-preview-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await build({
    ...config,
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'silent',
    build: { ...config.build, outDir: dist },
  });
  const launcher = await bundle({
    stdin: {
      contents:
        "import {previewInStore} from '../../frontend/admin/src/placement/placement-customer-preview.mts';window.previewInStore=previewInStore;",
      resolveDir: new URL('..', import.meta.url).pathname,
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  context.setDefaultTimeout(10_000);
  const requests: string[] = [];
  let html = productPage();
  const html200 = (body: string) => ({ status: 200, contentType: 'text/html', body });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(`${route.request().method()} ${url.href}`);
    if (url.pathname.startsWith('/cdn/')) {
      const body = await readFile(join(dist, url.pathname.slice('/cdn/'.length)));
      return route.fulfill({ body, contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' });
    }
    if (url.pathname === '/old/shirt')
      return route.fulfill(html200(`<script>location.replace('${storeDomain}/products/shirt'+location.hash)</script>`));
    if (url.pathname.startsWith('/products/')) return route.fulfill(html200(html));
    if (url.pathname === '/admin')
      return route.fulfill(
        html200(`<!doctype html><button>Go</button><script>${required(launcher.outputFiles[0]).text}</script>`),
      );
    return route.fulfill({ status: 404, body: '' });
  });
  return { context, requests, page: (value: string) => (html = value) };
}

/** Presses the button on a page of `origin`; the tab that opens is the store's. */
async function press(
  context: BrowserContext,
  options: { origin?: string; live?: boolean; address?: string; theme?: 'available' } = {},
): Promise<{ admin: Page; tab: Page }> {
  const admin = await context.newPage();
  await admin.goto(`${options.origin ?? app}/admin`);
  await admin.evaluate(
    ({ draft, uploaded, live, address, theme }) => {
      const host = window as unknown as Admin & { previewInStore: typeof previewInStore; shopify?: unknown };
      host.previewErrors = [];
      if (theme)
        host.shopify = {
          app: {
            extensions: async () => [
              {
                type: 'theme_app_extension',
                activations: [{ handle: 'cart-repair', target: 'body', status: theme, activations: [] }],
              },
            ],
          },
        };
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 100;
      canvas.getContext('2d')?.fillRect(0, 0, 100, 100);
      const url = 'blob:https://app.insigniacustomizer.com/1';
      const product = JSON.parse(JSON.stringify(draft).replaceAll(uploaded, url));
      const photos = new Map<string, Blob>();
      document.querySelector('button')?.addEventListener('click', () =>
        host.previewInStore({
          draft: { product, live, photo: (key) => photos.get(key) },
          read: async () => {
            const file = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
            photos.set(url, file as Blob);
            return {
              product: { status: 'ACTIVE', onlineStoreUrl: address, onlineStorePreviewUrl: null },
              config: { publication: { activeRevisionId: live ? 'revision' : null } },
            } as never;
          },
          t: (() => 'Preview of your draft. It can’t be ordered.') as never,
          onError: (reason) => host.previewErrors.push(reason),
        }),
      );
    },
    {
      draft,
      uploaded,
      live: options.live ?? false,
      address: options.address ?? `${store}/old/shirt`,
      theme: options.theme,
    },
  );
  const opened = context.waitForEvent('page');
  await admin.getByRole('button').click();
  return { admin, tab: await opened };
}

const errors = (admin: Page) => admin.evaluate(() => (window as unknown as Admin).previewErrors);
const hasOpener = (tab: Page) => tab.evaluate(() => window.opener !== null);
const designer = (tab: Page) => tab.frameLocator('dialog iframe');

test('a draft opens in the Designer on the product page, can be tried but not ordered, and leaves the page on close', {
  timeout: 90_000,
}, async (t) => {
  const { context, requests } = await stores(t);
  const { admin, tab } = await press(context);
  const notice = designer(tab).getByText('Preview of your draft. It can’t be ordered.', { exact: true });
  await notice.waitFor();
  // The store sent the visitor on to its own domain; the draft arrived all the same.
  assert.equal(tab.url(), `${storeDomain}/products/shirt`);
  assert.equal(await hasOpener(tab), false, 'the store page drops its link to the admin');
  await designer(tab).getByRole('heading', { name: draft.title, exact: true }).waitFor();
  assert.equal(await designer(tab).locator('img[src="x"]').count(), 0, 'the draft is text, never HTML');
  const photo = designer(tab).locator(`img[src^="blob:${storeDomain}/"]`).first();
  await photo.waitFor();
  assert.equal(
    await photo.evaluate((image: HTMLImageElement) => image.naturalWidth),
    100,
    'the uploaded photo arrives',
  );
  assert.doesNotMatch(await designer(tab).locator('body').innerText(), /7[.,]31|€|\$|add to cart/i);

  // Drawing the file never opens the address in its DOCTYPE (#1304): not through the page, nor past it to a real server.
  let opened = 0;
  const dtd = createServer((socket) => {
    opened++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => dtd.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => dtd.close(() => resolve())));
  const address = `http://127.0.0.1:${(dtd.address() as AddressInfo).port}/svg11.dtd`;
  const logo = await readFile(new URL('../../../frontend/designer/public/trail-logo.svg', import.meta.url), 'utf8');
  await designer(tab).getByRole('button', { name: 'Add artwork', exact: true }).first().click();
  await designer(tab).getByRole('button', { name: 'Choose artwork', exact: true }).click();
  await designer(tab)
    .locator('input[type=file]')
    .setInputFiles({
      name: 'logo.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(`<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "${address}">${logo}`),
    });
  await designer(tab).locator(`img[src^="blob:${storeDomain}/"]`).nth(1).waitFor();
  assert.doesNotMatch(await designer(tab).locator('body').innerText(), /\d\s?(cm|mm)\b/, 'no size it does not know');
  assert.deepEqual(
    requests.filter((request) => !request.startsWith('GET ') || /\/cart[/.]|\/apps\/insignia/.test(request)),
    [],
    'nothing is uploaded and the cart is never touched',
  );
  assert.deepEqual([opened, requests.filter((request) => request.includes('.dtd'))], [0, []]);

  await designer(tab).getByRole('button', { name: 'Close preview' }).click();
  await tab.locator('dialog').waitFor({ state: 'detached' });
  assert.equal(tab.isClosed(), false);
  await tab.getByRole('heading', { name: 'Shirt', exact: true }).waitFor();
  assert.deepEqual(await errors(admin), []);
});

test('a live setup opens the plain product page, which never gets a handle on the admin', {
  timeout: 60_000,
}, async (t) => {
  const { context, requests } = await stores(t);
  const { admin, tab } = await press(context, { live: true, address: `${storeDomain}/products/shirt` });
  await tab.getByRole('heading', { name: 'Shirt' }).waitFor();
  assert.equal(await hasOpener(tab), false);
  assert.equal(new URL(tab.url()).hash, '');
  await tab.waitForLoadState('networkidle');
  assert.equal(
    requests.some((request) => request.includes('draft-preview')),
    false,
    'an ordinary page never loads the preview code',
  );
  assert.deepEqual(await errors(admin), []);
});

test('a draft opens for a customer who buys for a company, and nothing asks for that company’s prices', {
  timeout: 60_000,
}, async (t) => {
  const { context, page, requests } = await stores(t);
  page(productPage().replace('page-product-id="111" ', '$&company-location="9" '));
  const { admin, tab } = await press(context);
  await designer(tab).getByText('Preview of your draft. It can’t be ordered.', { exact: true }).waitFor();
  assert.equal(await tab.locator('insignia-cart-repair[company-location="9"]').count(), 1);
  assert.deepEqual(
    requests.filter((request) => /\.js(\?|$)|\/apps\/insignia/.test(request) && !request.includes('/cdn/')),
    [],
  );
  assert.deepEqual(await errors(admin), []);
});

test('Insignia off in the theme closes the tab and says so', { timeout: 60_000 }, async (t) => {
  const { context } = await stores(t);
  const { admin, tab } = await press(context, { theme: 'available' });
  if (!tab.isClosed()) await tab.waitForEvent('close');
  assert.deepEqual(await errors(admin), ['theme-off']);
});

test('a store page shows nothing from another site or for another product', { timeout: 90_000 }, async (t) => {
  const { context, page } = await stores(t);
  const elsewhere = await press(context, { origin: 'https://evil.example.test' });
  await elsewhere.tab.waitForURL(`${storeDomain}/products/shirt`);
  await elsewhere.tab.waitForFunction(() => location.hash === '');
  page(productPage('222'));
  const other = await press(context);
  await other.tab.waitForURL(`${storeDomain}/products/shirt`);
  // Shopify's password page: no product, so nothing to wait for.
  page(productPage().replace('page-product-id="111" ', ''));
  const password = await press(context);
  await password.tab.waitForURL(`${storeDomain}/products/shirt#insignia-preview`);
  await password.tab.waitForFunction(() => window.opener === null, undefined, { timeout: 5000 });
  // Both tabs of the admin wait in vain, then say so; the store pages stay as they are.
  await Promise.all(
    [elsewhere, other].map(async ({ admin, tab }) => {
      await admin.waitForFunction(() => (window as unknown as Admin).previewErrors.length, undefined, {
        timeout: 15_000,
      });
      assert.deepEqual(await errors(admin), ['preview-not-started']);
      assert.equal(await tab.locator('dialog').count(), 0);
      await tab.waitForFunction(() => window.opener === null);
    }),
  );
});
