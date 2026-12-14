import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { build } from 'vite';
import config from '../vite.config.ts';
import { serverPort } from './support.mts';

const embed = (attributes = '') =>
  `<insignia-cart-repair ${attributes} proxy-base="/apps/insignia" cart-root="/" country="US" market-id="42"></insignia-cart-repair>`;
const integration = (attributes = '') =>
  `<insignia-theme-integration product-id="" ${attributes} proxy-base="/apps/insignia" cart-root="/" country="US" market-id="42" trigger-label="Customise"></insignia-theme-integration>`;
const productForm = `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button type="submit" name="add" class="button">Add to cart</button></form></product-form-component></section>`;

/** Each page loads the built bootstrap the way the theme does, with a hero image that keeps `load` about 1.5 s late. */
const pages: Record<string, { body: string; head?: string; immediate: boolean }> = {
  // Where Insignia is not needed at once: home and content pages, and a cart the Liquid marked clean.
  home: { body: embed('cart-clean') + integration('auto-placement="true"'), immediate: false },
  'product section without a purchase form': {
    body: `${productForm.replace(/<form[\s\S]*<\/form>/, '')}${embed('cart-clean')}${integration('auto-placement="false"')}`,
    immediate: false,
  },
  'product form with automatic placement off': {
    body: productForm + embed('cart-clean') + integration('auto-placement="false"'),
    immediate: false,
  },
  // Where it is: a Customise button, a known required product, a card automatic placement may replace, a cart with
  // designed lines (or no Liquid hint), and the Theme Editor.
  'manual Customise button': {
    body: `<insignia-buyer product-id="111" proxy-base="/apps/insignia"><button slot="trigger" class="button">Customise</button></insignia-buyer>${embed('cart-clean')}`,
    immediate: true,
  },
  'required product page': {
    body: productForm + embed('cart-clean') + integration('product-id="111" known-required auto-placement="true"'),
    immediate: true,
  },
  'collection cards': {
    body: `${'<quick-add-component data-product-id="111"><button name="add" class="button">Add</button></quick-add-component>'.repeat(3)}${embed('cart-clean')}${integration('auto-placement="true"')}`,
    immediate: true,
  },
  // Dawn's multi-variant card (quick add "standard"): no form until the buyer opens the modal, which fetches it.
  'Dawn quick-add modal cards': {
    body: `${[1, 2, 3]
      .map(
        (card) =>
          `<div class="card"><modal-opener data-modal="#QuickAdd-${card}"><button class="quick-add__submit button">Choose options</button></modal-opener><quick-add-modal id="QuickAdd-${card}" class="quick-add-modal"><div role="dialog" class="quick-add-modal__content"><div id="QuickAddInfo-${card}" class="quick-add-modal__content-info"></div></div></quick-add-modal></div>`,
      )
      .join('')}${embed('cart-clean')}${integration('auto-placement="true"')}`,
    immediate: true,
  },
  'cart with designed lines': { body: embed() + integration('auto-placement="true"'), immediate: true },
  'theme editor': {
    head: '<script>window.Shopify={designMode:true}</script>',
    body: embed('cart-clean') + integration('auto-placement="true"'),
    immediate: true,
  },
};

test('the theme entry starts at once only where the page needs Insignia, and otherwise after load at an idle moment', async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'insignia-theme-start-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await build({
    ...config,
    root: new URL('..', import.meta.url).pathname,
    logLevel: 'silent',
    build: { ...config.build, outDir: temporary },
  });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname.startsWith('/cdn/')) {
      try {
        const body = await readFile(join(temporary, url.pathname.slice('/cdn/'.length)));
        response.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.end(body);
      } catch {
        response.writeHead(404).end();
      }
      return;
    }
    if (url.pathname === '/hero.svg') {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      response.setHeader('Content-Type', 'image/svg+xml');
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
      return;
    }
    const page = pages[url.searchParams.get('page') ?? ''];
    if (!page) return response.writeHead(404).end();
    response.setHeader('Content-Type', 'text/html');
    response.end(
      `<!doctype html><html lang="en"><head>${page.head ?? ''}<script src="/cdn/insignia-storefront.js" defer></script></head><body><img src="/hero.svg" alt="">${page.body}</body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  for (const [name, expected] of Object.entries(pages)) {
    const page = await browser.newPage();
    const cartReads: string[] = [];
    await page.route('**/cart.js', (route) => {
      cartReads.push(route.request().url());
      return route.fulfill({ json: { items: [], attributes: {}, currency: 'USD' } });
    });
    await page.route('**/apps/insignia/v1/**', (route) =>
      route.fulfill({ json: { productId: '111', configured: false } }),
    );
    await page.addInitScript(() => addEventListener('load', () => Reflect.set(window, 'loadedAt', performance.now())));
    await page.goto(`http://127.0.0.1:${serverPort(server)}/?page=${encodeURIComponent(name)}`, {
      waitUntil: 'load',
    });
    // The theme entry is defined in every case: late, not never.
    await page.waitForFunction(() => !!customElements.get('insignia-cart-repair'), undefined, { timeout: 8000 });
    const timing = await page.evaluate(() => ({
      load: Reflect.get(window, 'loadedAt') as number,
      element: performance
        .getEntriesByType('resource')
        .find((entry) => new URL(entry.name).pathname === '/cdn/insignia-element.js')?.startTime,
    }));
    assert.ok(timing.element !== undefined, `${name}: the entry is requested`);
    if (expected.immediate)
      assert.ok(
        timing.element < timing.load - 500,
        `${name}: the entry starts at once (${Math.round(timing.element)} ms, load ${Math.round(timing.load)} ms)`,
      );
    else
      assert.ok(
        timing.element >= timing.load,
        `${name}: the entry waits for load (${Math.round(timing.element)} ms, load ${Math.round(timing.load)} ms)`,
      );
    await page.waitForTimeout(200);
    assert.equal(
      cartReads.length,
      name === 'cart with designed lines' ? 1 : 0,
      `${name}: only a cart the Liquid did not mark clean is read on load`,
    );
    await page.close();
  }
});
