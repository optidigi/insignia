import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DesignerReportSchema } from '@insignia/contracts';
import { chromium, type Frame, type Page } from 'playwright';
import type { Connect } from 'vite';
import { handleBuyerRequest } from '../../web/src/server/buyer/http.ts';
import { withDesignerUsage } from '../../web/src/server/buyer/usage-http.ts';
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
const GARMENT: Record<string, number> = { NL: 2000, GB: 1709, JP: 353100 };

/**
 * Shopify's signed routing, catalog, entitlement, readiness and cart are synthetic; a signed price
 * holds only in its signed country.
 */
async function openStore(t: TestContext, { fakeClock = true } = {}) {
  const f = await fixture(t, { representativePricing: true, selectedBrowser: true });
  const state = {
    country: 'NL',
    items: [
      { key: 'ordinary', variant_id: 999, product_id: 888, quantity: 2, properties: { gift: true } },
    ] as AjaxItem[],
    attributes: {} as Record<string, string>,
    adds: 0,
    confirmed: false,
    markets: [] as (string | null)[],
    /** How the server takes usage reports. `old`: it knows nothing of them. `codes`: it takes no details. */
    usage: 'old' as 'old' | 'codes' | 'counts' | 'hangs' | 'refuses',
    reports: [] as { body: string; query: string; referrer: string | undefined }[],
    adding: Promise.resolve(),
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
        if (url.pathname === `${prefix}usage`) {
          const body = await new Response(webBody(req)).text();
          state.reports.push({ body, query: url.search, referrer: req.headers.referer });
          if (state.usage === 'hangs') return;
          res.statusCode = ['codes', 'counts'].includes(state.usage) ? 204 : 401;
          res.end();
          return;
        }
        url.searchParams.set('shop', f.shopDomain);
        const init: RequestInit & { duplex?: 'half' } = {
          method: req.method,
          headers: nodeHeaders(req.headers),
          ...(req.method === 'GET' ? {} : { body: webBody(req), duplex: 'half' }),
        };
        const request = new Request(url, init);
        const route = url.pathname.slice(prefix.length);
        const response = withDesignerUsage(route, await handleBuyerRequest(request, f.services, route), {
          enabled: state.usage !== 'old',
        });
        if (state.usage === 'codes' && response.headers.has('X-Insignia-Usage'))
          response.headers.set('X-Insignia-Usage', '1');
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
        await state.adding;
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
  if (fakeClock) await page.clock.install({ time: new Date('2026-10-12T12:00:00Z') });
  await page.route('https://synthetic.invalid/product.png', (route) => route.fulfill(previewPhoto));
  const frame = page.frameLocator('dialog[open] iframe');
  async function visit(element: 'insignia-buyer' | 'insignia-cart-repair', country: string, hash = '') {
    state.country = country;
    await page.goto(`http://127.0.0.1:${serverPort(server.httpServer)}/${hash}`);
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
  async function design(country: string, quantity = 3) {
    await visit('insignia-buyer', country);
    await page.getByRole('button', { name: 'Customize this product' }).click();
    await frame.getByRole('button', { name: 'Add artwork', exact: true }).first().click();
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
  async function open() {
    await page.getByRole('button', { name: 'Customize this product' }).click();
    await frame.locator('.app').waitFor({ timeout: 10_000 });
  }
  async function close() {
    await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
    const question = frame.locator('.close-dialog').getByRole('button', { name: 'Close', exact: true });
    const dialog = page.locator('dialog');
    // The Designer asks first when there is work to lose.
    for (let tries = 0; (await dialog.isVisible()) && !(await question.isVisible()) && tries < 40; tries++)
      await delay(50);
    if (await question.isVisible()) await question.click();
    await dialog.waitFor({ state: 'hidden' });
  }
  /** Waits for as many reports as named, and a moment longer for one too many. Gives them with their details. */
  async function reported(...codes: string[]) {
    for (let tries = 0; state.reports.length < codes.length && tries < 40; tries++) await delay(50);
    await delay(300);
    const reports = state.reports.splice(0).map(({ body, ...rest }) => {
      assert.deepEqual(rest, { query: '', referrer: undefined });
      return DesignerReportSchema.parse(JSON.parse(body));
    });
    assert.deepEqual(
      reports.map((report) => ('code' in report ? report.code : 'crash')),
      codes,
    );
    return reports;
  }
  return { f, state, page, frame, visit, design, total, add, signed, open, close, reported };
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
}

for (const usage of ['counts', 'hangs', 'refuses'] as const)
  test(
    `usage: adding to the cart is reported once, and never as left, when the server ${usage}`,
    needsDatabase,
    async (t) => {
      const { state, design, total, add, reported } = await openStore(t);
      state.usage = usage;
      await design('NL');
      await total('€90.00');
      await add();
      assert.equal(state.adds, 1);
      await reported('opened', 'added_to_cart');
    },
  );

test('usage: each opening ends with the furthest step, also when the page goes away', needsDatabase, async (t) => {
  const { state, page, frame, visit, open, close, reported } = await openStore(t);
  // An answer that never comes holds up nothing here either.
  state.usage = 'hangs';
  await visit('insignia-buyer', 'NL');
  await page.getByRole('button', { name: 'Customize this product' }).hover();
  await delay(1000);
  await reported();
  await open();
  await frame.getByRole('button', { name: 'Add artwork', exact: true }).first().click();
  const choose = (name: string, mimeType: string) =>
    frame.locator('input[type=file]').setInputFiles({ name, mimeType, buffer: Buffer.from('x') });
  await choose('Jan de Vries.pdf', 'application/pdf');
  await frame.getByText('Choose a PNG, JPG or SVG image.').waitFor();
  await reported('opened', 'refused_unsupported_file_type');
  await page.keyboard.press('Escape');
  await close();
  await reported('left_artwork');

  await open();
  await frame.getByRole('button', { name: 'Choose artwork', exact: true }).click();
  await frame.getByRole('button', { name: 'Provide artwork later', exact: true }).click();
  await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
  await frame.locator('input[inputmode=numeric]:enabled').first().waitFor();
  await frame.getByRole('button', { name: 'Artwork', exact: true }).click();
  await reported('opened');
  await page.goto('about:blank');
  await reported('left_quantities');
});

test('usage: a Designer closed while the cart is written ends as added', needsDatabase, async (t) => {
  const { state, page, frame, design, total, reported } = await openStore(t);
  state.usage = 'counts';
  await design('NL');
  await total('€90.00');
  let written = () => {};
  state.adding = new Promise<void>((resolve) => {
    written = resolve;
  });
  const adding = page.waitForRequest('**/cart/add.js');
  await frame.getByRole('button', { name: 'Add to cart', exact: true }).click();
  await adding;
  await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
  await page.locator('dialog').waitFor({ state: 'hidden' });
  await reported('opened');
  written();
  await reported('added_to_cart');
});

test('usage: a Designer that can’t open is an error with its reason, not an opening', needsDatabase, async (t) => {
  const { state, page, visit, reported } = await openStore(t);
  state.usage = 'counts';
  await visit('insignia-buyer', 'NL');
  await page.route('**/v1/config?*', (route) =>
    route.fulfill({
      status: 422,
      headers: { 'X-Insignia-Usage': '1' },
      json: { code: 'UNSUPPORTED_MARKET', message: 'No' },
    }),
  );
  await page.getByRole('button', { name: 'Customize this product' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await reported('error_unsupported_market');
});

test('usage: a Designer that isn’t on screen never ends the one that is', needsDatabase, async (t) => {
  const { state, page, frame, visit, close, total, add, reported } = await openStore(t);
  state.usage = 'counts';
  await visit('insignia-buyer', 'NL');
  await page.evaluate(() => {
    const bar = document.querySelector('insignia-buyer')?.cloneNode();
    if (!(bar instanceof HTMLElement)) return;
    bar.id = 'bar';
    document.body.append(bar);
  });
  const bar = page.locator('#bar').getByRole('button', { name: 'Customize this product' });
  const main = page.locator('insignia-buyer:not(#bar)').getByRole('button', { name: 'Customize this product' });
  const redraw = () =>
    page.evaluate(() => {
      const bar = document.querySelector('#bar');
      bar?.replaceWith(bar.cloneNode());
    });
  const show = async (button: typeof bar) => {
    await button.click();
    await frame.locator('.app').waitFor({ timeout: 10_000 });
  };
  await show(bar);
  await close();
  await reported('opened', 'left_artwork');
  // The theme redraws a bar whose Designer is closed, then one whose Designer is on screen.
  await show(main);
  await redraw();
  await reported('opened');
  await close();
  await reported('left_artwork');
  await show(bar);
  await redraw();
  await reported('opened', 'left_artwork');

  // A Designer prepared by hovering expires.
  await bar.hover();
  await page.locator('dialog:not([open]) iframe').nth(1).waitFor({ state: 'attached' });
  await show(main);
  await page.clock.fastForward(61_000);
  await page.locator('dialog:not([open]) iframe').waitFor({ state: 'detached' });
  await reported('opened');
  await frame.getByRole('button', { name: 'Add artwork', exact: true }).first().click();
  await frame.getByRole('button', { name: 'Provide artwork later', exact: true }).click();
  await frame.getByRole('button', { name: 'Choose quantities', exact: true }).click();
  await frame.locator('input[inputmode=numeric]:enabled').first().fill('3');
  await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
  await total('€90.00');
  await add();
  await reported('added_to_cart');
});

test('usage: an error that stays is reported once per opening', needsDatabase, async (t) => {
  const { state, page, frame, design, open, close, reported } = await openStore(t);
  state.usage = 'counts';
  let asked = 0;
  await page.route('**/v1/quote-proposals*', (route) => {
    asked++;
    return route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'No' } });
  });
  await design('NL');
  for (let visits = 0; visits < 2; visits++) {
    await frame.getByRole('button', { name: 'Quantities', exact: true }).click();
    await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
    await delay(300);
  }
  assert.ok(asked > 1);
  await reported('opened', 'error_unsupported_market');
  await close();
  await reported('left_review');
  await open();
  await frame.getByRole('button', { name: 'Quantities', exact: true }).click();
  await frame.getByRole('button', { name: 'Review', exact: true }).last().click();
  await reported('opened', 'error_unsupported_market');
});

test('usage: only the first opening has a time, and an older server gets no details', needsDatabase, async (t) => {
  // The fake clock hides the press.
  const { state, page, frame, visit, close, reported } = await openStore(t, { fakeClock: false });
  state.usage = 'counts';
  await visit('insignia-buyer', 'NL');
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('**/v1/config?*', async (route) => {
    await held;
    await route.continue();
  });
  const customize = page.getByRole('button', { name: 'Customize this product' });
  await customize.click();
  // As if the press was ten seconds ago.
  const presses = await page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 10_000;
    return performance.getEntriesByName('insignia-customize').length;
  });
  assert.equal(presses, 1);
  answer();
  await frame.locator('.app').waitFor({ timeout: 10_000 });
  const opened = { code: 'opened', device: 'computer', language: 'en' };
  assert.deepEqual(await reported('opened'), [{ ...opened, took: 'over_5s' }]);
  await close();
  assert.deepEqual(await reported('left_artwork'), [{ code: 'left_artwork', device: 'computer', used: [] }]);
  await customize.click();
  await frame.locator('.app').waitFor({ timeout: 10_000 });
  assert.deepEqual(await reported('opened'), [opened]);

  await page.goto('about:blank');
  await reported('left_artwork');
  state.usage = 'codes';
  await visit('insignia-buyer', 'NL');
  await customize.click();
  await frame.locator('.app').waitFor({ timeout: 10_000 });
  assert.deepEqual(await reported('opened'), [{ code: 'opened' }]);
  await close();
  assert.deepEqual(await reported('left_artwork'), [{ code: 'left_artwork' }]);
});

/** Lets a page or frame throw. `file`: the URL of the last file on the stack. */
const crash = (where: Page | Frame, file: string) =>
  where.evaluate((file) => {
    const error = new TypeError('Shirt for Jan');
    error.stack = `TypeError: Shirt for Jan\n    at draw (${file}:3:14)`;
    setTimeout(() => {
      throw error;
    });
  }, file);

test('usage: a crash of ours is reported once with only its place, and a theme’s isn’t', needsDatabase, async (t) => {
  // The fake clock catches what a timer throws.
  const { state, page, visit, open } = await openStore(t, { fakeClock: false });
  state.usage = 'counts';
  const urls: string[] = [];
  page.on('request', (request) => urls.push(request.url()));
  const loaded = (file: RegExp) => required(urls.find((url) => file.test(url)));
  await visit('insignia-buyer', 'NL');
  await open();
  const inside = required(await (await page.locator('dialog[open] iframe').elementHandle())?.contentFrame());
  const built = loaded(/\/insignia-[^/]+\.js/);
  const own = loaded(/\/designer\/usage\.ts/);
  const beside = (file: string) => new URL('insignia-crash.js', file).href;
  for (let times = 0; times < 2; times++) await crash(inside, beside(built));
  await crash(page, beside(own));
  await crash(page, new URL('/theme.js', own).href);
  await delay(500);
  const place = { type: 'TypeError', file: 'insignia-crash.js', line: 3, column: 14 };
  const [opened, ...crashes] = state.reports.map(({ body }) => JSON.parse(body));
  assert.equal(opened.code, 'opened');
  assert.deepEqual(crashes, [{ error: place }, { error: place }], 'one of the frame and one of the page');
});

test('usage: an older server, a merchant’s preview and the theme editor get no report', needsDatabase, async (t) => {
  // The fake clock hides the address the page was opened with.
  const { state, page, visit, open, close, reported } = await openStore(t, { fakeClock: false });
  await visit('insignia-buyer', 'NL');
  await open();
  await close();
  await reported();
  state.usage = 'counts';
  await page.goto('about:blank');
  await visit('insignia-buyer', 'NL', '#insignia-preview');
  // Themes write their own address over it.
  await page.evaluate(() => history.replaceState(null, '', '/?variant=222'));
  await open();
  await close();
  await reported();
  await page.goto('about:blank');
  await page.addInitScript(() => Object.assign(window, { Shopify: { designMode: true } }));
  await visit('insignia-buyer', 'NL');
  await open();
  await close();
  await reported();
});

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
