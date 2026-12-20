import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import { build } from 'esbuild';
import type { Browser, BrowserType } from 'playwright';
import { required, serverPort } from './support.mts';

/** The smallest product the Designer renders: one white shirt in one size, one position and one method. */
export const designerProduct = {
  id: 'shirt-product',
  name: 'Shirt',
  description: 'Shirt',
  storeName: 'Store',
  productName: 'Shirt',
  productDescription: 'Shirt',
  basePrice: 1000,
  currency: 'USD',
  locale: 'en',
  preview: 'photo',
  maxQuantity: 100,
  artworkLater: false,
  sizes: [{ id: 'small', label: 'Small' }],
  colors: [
    {
      id: 'white',
      name: 'White',
      availableSizeIds: ['small'],
      images: {
        front:
          'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"%3E%3Crect width="1000" height="1000" fill="white"/%3E%3C/svg%3E',
      },
    },
  ],
  variantMatrix: [{ rowId: 'white', columnId: 'small', variantId: '101', available: true }],
  views: [{ id: 'front', label: 'Front', illustration: 'front' }],
  positions: [
    {
      id: 'chest',
      name: 'Chest',
      view: 'front',
      x: 50,
      y: 50,
      width: 20,
      dimensions: [10],
      sizePrices: [0],
      price: 0,
      methodIds: ['print'],
    },
  ],
  methods: [{ id: 'print', label: 'Print', surcharge: 0 }],
};

/** A design that already has the product's one position filled with an uploaded logo. */
export const placedLogo = {
  initialPrints: [{ id: 'chest', method: 'print', size: 0, artworkId: 'asset' }],
  initialArtworks: [
    {
      id: 'asset',
      name: 'Logo.png',
      url: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/%3E',
      width: 100,
      height: 100,
    },
  ],
};

/** One module of `src/designer`, bundled for the browser. */
export async function bundleDesignerModule(name: string, conditions?: string[]): Promise<string> {
  const bundle = await build({
    entryPoints: [new URL(`../src/designer/${name}`, import.meta.url).pathname],
    bundle: true,
    write: false,
    loader: { '.css': 'text' },
    format: 'esm',
    platform: 'browser',
    ...(conditions ? { conditions } : {}),
  });
  return required(bundle.outputFiles[0]).text;
}

/** The frame script built from source, in place of the built storefront's. */
export async function bundleDesignerFrame(): Promise<string> {
  const bundle = await build({
    entryPoints: [new URL('../src/designer/frame.tsx', import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    define: { 'import.meta.env.DEV': 'false' },
    jsx: 'automatic',
    jsxImportSource: 'preact',
    loader: { '.css': 'text' },
    logLevel: 'error',
  });
  return required(bundle.outputFiles[0]).text;
}

let sources: Promise<{ '/host.js': string; '/insignia-designer-frame.js': string }> | undefined;
/** The real host module and the source frame, built once per test file. */
export const designerScripts = () =>
  (sources ??= Promise.all([bundleDesignerModule('frame-host.ts'), bundleDesignerFrame()]).then(([host, frame]) => ({
    '/host.js': host,
    '/insignia-designer-frame.js': frame,
  })));

/**
 * A browser and a local shop: `page` is the HTML of its home and product pages, `scripts` are served by path, and
 * every other Insignia file comes from the built storefront. Both close when the test ends.
 */
export async function openShop(
  t: TestContext,
  engine: BrowserType,
  page: string | ((url: URL) => string),
  scripts: Record<string, string> = {},
): Promise<{ browser: Browser; origin: string }> {
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://fixture.test');
      const path = url.pathname;
      // Shopify storefront pages refuse framing.
      response.setHeader('X-Frame-Options', 'DENY');
      if (path === '/' || path.startsWith('/products/')) {
        response.setHeader('Content-Type', 'text/html');
        response.end(typeof page === 'string' ? page : page(url));
      } else if (scripts[path] !== undefined) {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(scripts[path]);
      } else if (/^\/insignia-[A-Za-z0-9_.-]+\.(?:js|css)$/.test(path)) {
        response.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.end(await readFile(new URL(`../dist${path}`, import.meta.url)));
      } else {
        response.statusCode = 404;
        response.end();
      }
    })().catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser: Browser | undefined;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
  browser = await engine.launch({ headless: true });
  return { browser, origin: `http://127.0.0.1:${serverPort(server)}` };
}
