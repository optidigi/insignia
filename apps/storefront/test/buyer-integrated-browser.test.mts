import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { chromium } from 'playwright';
import type { Connect } from 'vite';
import { handleBuyerRequest } from '../../web/src/server/buyer/http.ts';
import { fixture } from '../../web/test/support/buyer-fixture.mts';
import {
  type AjaxItem,
  ajaxBody,
  createStorefrontTestServer as createServer,
  previewPhoto,
  record,
  required,
  selectedFrameAssets,
  serverPort,
  text,
} from './support.mts';

const CURRENCIES: Record<string, string> = { NL: 'EUR', GB: 'GBP', JP: 'JPY' };
/** What Shopify charges for the garment alone, in hundredths. */
const GARMENT: Record<string, number> = { NL: 2000, GB: 1709, JP: 353100 };

/**
 * Actual browser -> HTTP -> real HMAC/quote/signing/PG -> HTTP Ajax adapter. Shopify's signed routing, catalog,
 * entitlement/readiness and cart provider are synthetic boundaries. The cart is in the currency of `state.country`, and
 * a customized line keeps its signed price only in the country it was signed for, as Transform and checkout decide.
 */
async function openStore(t: TestContext) {
  const f = await fixture(t, { representativePricing: true, selectedBrowser: true });
  const state = {
    country: 'NL',
    items: [
      { key: 'ordinary', variant_id: 999, product_id: 888, quantity: 2, properties: { gift: true } },
    ] as AjaxItem[],
    attributes: {} as Record<string, string>,
    adds: 0,
    confirmed: false,
    /** The Market of every configuration read. */
    markets: [] as (string | null)[],
  };
  const cart = () => ({
    items: state.items.map((item) => {
      const line = item.properties._insignia_line_v3;
      if (typeof line !== 'string') return { ...item, original_price: 500 };
      const bytes = Buffer.from(line, 'base64url');
      const hundredths = Number(bytes.readBigUInt64BE(186)) * (bytes[65] === 0 ? 100 : 1);
      const signedHere = bytes.toString('latin1', 66, 68) === state.country;
      return { ...item, original_price: signedHere ? hundredths : GARMENT[state.country] };
    }),
    attributes: state.attributes,
    currency: CURRENCIES[state.country],
  });
  const boundary: Connect.NextHandleFunction = (req, res, next) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://local.test');
      const prefix = '/apps/insignia/v1/';
      if (url.pathname === '/cart') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<main><h1>Native cart</h1></main>');
        return;
      }
      if (url.pathname.startsWith(prefix)) {
        if (url.pathname.endsWith('/config')) state.markets.push(url.searchParams.get('marketId'));
        // This local adapter substitutes the Shopify-signed routing boundary, not buyer-supplied tenant authority.
        url.searchParams.set('shop', f.shopDomain);
        const init: RequestInit & { duplex?: 'half' } = {
          method: req.method,
          headers: nodeHeaders(req.headers),
          ...(req.method === 'GET' ? {} : { body: webBody(req), duplex: 'half' }),
        };
        const request = new Request(url, init);
        const response = await handleBuyerRequest(request, f.services, url.pathname.slice(prefix.length));
        if (url.pathname.endsWith('/confirm') && response.status === 200) state.confirmed = true;
        res.statusCode = response.status;
        for (const [key, value] of response.headers) res.setHeader(key, value);
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      if (url.pathname === '/cart.js') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cart()));
        return;
      }
      if (url.pathname === '/cart/update.js') {
        const body = ajaxBody(await new Response(webBody(req)).json());
        if (body.updates) state.items = state.items.filter((item) => body.updates?.[item.key] !== 0);
        Object.assign(state.attributes, body.attributes ?? {});
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cart()));
        return;
      }
      if (url.pathname === '/cart/add.js') {
        state.adds++;
        const body = ajaxBody(await new Response(webBody(req)).json());
        state.items = [
          ...state.items,
          ...required(body.items).map((item, index) => ({
            key: `custom-${state.adds}-${index}`,
            variant_id: item.id,
            product_id: f.productId,
            quantity: item.quantity,
            properties: item.properties,
          })),
        ];
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ items: state.items }));
        return;
      }
      next();
    })().catch((error) => {
      res.statusCode = 500;
      res.end('Synthetic HTTP boundary failed');
      t.diagnostic(error instanceof Error ? error.message : 'Unknown fixture boundary failure');
    });
  };
  const server = await createServer({
    plugins: [
      selectedFrameAssets(),
      {
        name: 'synthetic-buyer-http',
        configureServer(server) {
          server.middlewares.use(boundary);
        },
      },
    ],
    server: { host: '127.0.0.1', port: 0, strictPort: true, watch: null },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-10-12T12:00:00Z') });
  await page.route('https://synthetic.invalid/product.png', (route) => route.fulfill(previewPhoto));
  const frame = page.frameLocator('iframe');
  /** Opens a page of the shop as a visitor in `country`, with one Insignia element of the theme on it. */
  async function visit(element: 'insignia-buyer' | 'insignia-cart-repair', country: string) {
    state.country = country;
    await page.goto(`http://127.0.0.1:${serverPort(server.httpServer)}`);
    await page.evaluate(
      ({ element, productId, country }) => {
        const host = document.createElement(element);
        host.setAttribute('country', country);
        host.setAttribute('market-id', '42');
        if (element === 'insignia-buyer') host.setAttribute('product-id', productId);
        else host.setAttribute('review-label', 'Review customized items');
        document.body.append(host);
      },
      { element, productId: f.productId, country },
    );
  }
  /** A new design up to its review. */
  async function design(country: string, quantity = 3) {
    await visit('insignia-buyer', country);
    await page.getByRole('button', { name: 'Customize this product' }).click();
    await frame.getByRole('button', { name: 'Add artwork', exact: true }).first().click();
    await frame.locator('.artwork-choice').first().click();
    await frame.getByRole('button', { name: 'Provide artwork later', exact: true }).click();
    await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    await frame.locator('input[inputmode=numeric]:enabled').first().fill(String(quantity));
    const proposed = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/quote-proposals'));
    await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
    return proposed;
  }
  const total = (text: string) =>
    frame.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 10_000 });
  async function add() {
    await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await page.waitForURL('**/cart');
    await page.getByRole('heading', { name: 'Native cart', exact: true }).waitFor();
  }
  /** The customized lines as signed: currency, country, unit price and quantity. */
  const signed = () =>
    state.items
      .filter((item) => item.properties._insignia_line_v3)
      .map((item) => {
        const bytes = Buffer.from(text(item.properties._insignia_line_v3), 'base64url');
        return [
          bytes.toString('latin1', 62, 65),
          bytes.toString('latin1', 66, 68),
          bytes.readBigUInt64BE(186).toString(),
          item.quantity,
        ];
      });
  return { f, state, page, frame, visit, design, total, add, signed };
}
const needsDatabase = { skip: !process.env.DATABASE_URL };

test(
  'buyer purchases the EUR90 Lean quote through actual HTTP, real signing and PostgreSQL while ordinary cart stays exact',
  needsDatabase,
  async (t) => {
    const { f, state, page, design, total, add } = await openStore(t);
    const proposalResponse = await design('NL');
    assert.equal(proposalResponse.status(), 200, await proposalResponse.text());
    await total('€90.00');
    if (process.env.M7_DEMO_SCREENSHOT) await page.screenshot({ path: process.env.M7_DEMO_SCREENSHOT, fullPage: true });
    await add();
    const { items } = state;
    assert.equal(state.adds, 1);
    assert.equal(state.confirmed, true);
    assert.deepEqual(items[0], {
      key: 'ordinary',
      variant_id: 999,
      product_id: 888,
      quantity: 2,
      properties: { gift: true },
    });
    assert.equal(required(items[1]).variant_id, '222');
    assert.equal(
      items.slice(1).reduce((sum, item) => sum + item.quantity, 0),
      3,
    );
    assert.ok(items.slice(1).every((item) => item.variant_id === '222'));
    // Each customized line carries its own v3 authorization; no v2 carrier or cart attribute is written.
    assert.deepEqual(Object.keys(required(items[1]).properties), ['_insignia_line_v3', '_customized_label']);
    assert.equal(required(items[1]).properties._customized_label, 'Customized: Front');
    assert.ok(text(required(items[1]).properties._insignia_line_v3).length >= 259);
    assert.deepEqual(state.attributes, {});
    assert.equal(f.signings(), 1);
    const accepted = (await f.pool.query('SELECT quote_value FROM accepted_quotes WHERE shop_id=$1', [f.shopId])).rows;
    assert.equal(accepted.length, 1);
    const economics = record(record(required(accepted[0]).quote_value).economics);
    assert.equal(economics.totalMinor, '9000');
    assert.equal(economics.customizedQuantity, 3);
    assert(Array.isArray(economics.groups));
    const firstGroup = record(required(economics.groups[0]));
    assert.equal(firstGroup.setupMinor, '0');
    assert.equal(firstGroup.customizationUnitMinor, '1000');
    assert.equal(firstGroup.baseTotalMinor, '6000');
  },
);

// 20.00 and 10.00 euros at Shopify's recorded rates: £17.09 + £8.54 and ¥3,531 + ¥1,766.
for (const { country, currency, unit, total: price } of [
  { country: 'GB', currency: 'GBP', unit: '2563', total: '£76.89' },
  { country: 'JP', currency: 'JPY', unit: '5297', total: '¥15,891' },
]) {
  test(`a shopper who pays in ${currency} reviews the price and adds the design`, needsDatabase, async (t) => {
    const store = await openStore(t);
    await store.design(country);
    await store.total(price);
    await store.add();
    assert.deepEqual(store.signed(), [[currency, country, unit, 3]]);
  });

  test(`a cart customized in euros can be updated after a switch to ${currency}`, needsDatabase, async (t) => {
    const store = await openStore(t);
    const { page, frame } = store;
    await store.design('NL');
    await store.total('€90.00');
    await store.add();
    await store.visit('insignia-cart-repair', country);
    await page
      .getByText('Prices may have changed for your country or currency. Review customized items to update them.')
      .waitFor();
    await page.getByRole('button', { name: 'Review customized items' }).click();
    await frame.locator('.app').waitFor({ timeout: 10_000 });
    await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
    await store.total(price);
    await frame.getByRole('button', { name: 'Update cart', exact: true }).click();
    await page.waitForURL('**/cart');
    assert.deepEqual(store.signed(), [[currency, country, unit, 3]]);
    assert.equal(store.state.items.length, 2, 'the ordinary line stays');
    assert.deepEqual([...new Set(store.state.markets)], ['42'], 'every read names the Market');
  });

  for (const removal of ['Review removing this customization', 'Review removing all customized items'])
    test(`after a switch to ${currency} the repair view removes: ${removal}`, needsDatabase, async (t) => {
      const store = await openStore(t);
      const { page, frame } = store;
      await store.design('NL');
      await store.total('€90.00');
      await store.add();
      // After the notice and the opening, the product answers without prices (as for a price rule the Designer cannot
      // show), so only the repair view can open.
      let reads = 0;
      await page.route('**/v1/config?**', async (route) => {
        if (++reads <= 2) return route.continue();
        const response = await route.fetch();
        const { shopCurrency, decorationPrices, ...priceless } = await response.json();
        await route.fulfill({ response, json: { ...priceless, ready: false } });
      });
      await store.visit('insignia-cart-repair', country);
      await page.getByRole('button', { name: 'Review customized items' }).click();
      await frame.getByRole('button', { name: removal, exact: true }).click();
      await frame.getByRole('button', { name: 'Confirm cart update', exact: true }).click();
      await page.waitForURL('**/cart');
      assert.deepEqual(
        store.state.items.map((item) => item.key),
        ['ordinary'],
      );
    });

  test(
    `after a switch to ${currency} the repair view removes one design and signs the other again`,
    needsDatabase,
    async (t) => {
      const store = await openStore(t);
      const { page, frame } = store;
      await store.design('NL');
      await store.add();
      await store.design('NL', 2);
      await store.add();
      assert.deepEqual(
        store
          .signed()
          .map((line) => line[3])
          .sort(),
        [2, 3],
      );
      // After the notice and the opening, the product answers without its currency, so only the repair view can open. Its
      // choices are still offered, so the design that stays can be priced.
      let reads = 0;
      await page.route('**/v1/config?**', async (route) => {
        if (++reads <= 2) return route.continue();
        const response = await route.fetch();
        const { shopCurrency, decorationPrices, ...priceless } = await response.json();
        await route.fulfill({ response, json: priceless });
      });
      await store.visit('insignia-cart-repair', country);
      await page.getByRole('button', { name: 'Review customized items' }).click();
      await frame.getByRole('button', { name: 'Review removing this customization', exact: true }).click();
      await frame.getByRole('heading', { name: 'To be removed', exact: true }).waitFor();
      // Either design may be the one the shopper opened: the other one stays.
      const removed = /([23]) items$/.exec(await frame.getByRole('listitem').innerText())?.[1];
      assert.ok(removed);
      await frame.getByRole('button', { name: 'Confirm cart update', exact: true }).click();
      await page.waitForURL('**/cart');
      assert.deepEqual(store.signed(), [[currency, country, unit, 5 - Number(removed)]]);
      assert.equal(store.state.items.length, 2, 'the ordinary line stays');
    },
  );
}

function nodeHeaders(values: import('node:http').IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (value !== undefined) headers.set(key, value);
  }
  return headers;
}
function webBody(request: import('node:http').IncomingMessage): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of request) {
          assert(Buffer.isBuffer(chunk));
          controller.enqueue(Uint8Array.from(chunk));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}
