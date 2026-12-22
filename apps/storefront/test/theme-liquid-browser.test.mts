import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Liquid } from 'liquidjs';
import { chromium, type Locator, type Page } from 'playwright';
import type { Plugin } from 'vite';
import type { BuyerConfig } from '../src/buyer.ts';
import {
  createStorefrontTestServer,
  eligibilityAnswer,
  lineCarriers,
  required,
  selectedFrameAssets,
  serverPort,
} from './support.mts';

type StorefrontMarket = { root: string; country: string; marketId: string };
/** The parts of Shopify's Liquid `cart` the embed reads. */
type ThemeCart = {
  item_count: number;
  items: { properties: Record<string, string> }[];
  attributes: Record<string, string>;
};

/** Shopify's `t` filter HTML-escapes a translation unless its key ends in `_html`. */
function shopifyTranslationEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
function flattenLocale(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') return { [prefix]: value };
  return Object.assign(
    {},
    ...Object.entries(value as Record<string, unknown>).map(([key, child]) =>
      flattenLocale(child, prefix ? `${prefix}.${key}` : key),
    ),
  );
}

async function renderTheme(
  t: TestContext,
  mode: 'required' | 'optional' | null,
  manual = false,
  options: {
    locale?: 'en.default' | 'fr';
    buttonLabel?: string;
    market?: StorefrontMarket;
    /** Shopify's product.available; the fixture leaves it unset (nil) unless a test states it. */
    available?: boolean;
    /** Shopify's `cart` object; the fixture leaves it unset (no cart hint) unless a test states it. */
    cart?: ThemeCart;
    /** Shopify's `customer` object; nil for a guest. */
    customer?: { 'b2b?': boolean; name: string; current_company: { name: string } | null };
    /** A page that is not a product page, as the cart: Liquid has no `product` there. */
    noProduct?: boolean;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-liquid-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = new URL('../../../extensions/insignia-theme/', import.meta.url);
  // Observed Shopify app-render boundary, separate from Liquid syntax rendering.
  // Shopify inserts these comments around each snippet, including inside captures.
  for (const name of await readdir(new URL('snippets/', source))) {
    const content = await readFile(new URL(`snippets/${name}`, source), 'utf8');
    await writeFile(
      join(directory, name),
      `<!-- BEGIN app snippet: ${name.replace(/\.liquid$/, '')} -->${content}<!-- END app snippet -->`,
    );
  }
  const generation = 'a'.repeat(32);
  const engine = new Liquid({
    root: directory,
    partials: directory,
    extname: '.liquid',
    globals: {
      // Shopify's global object: also visible inside a rendered snippet.
      ...(options.customer ? { customer: options.customer } : {}),
      shop: {
        name: 'Demo & Co.',
        metafields: { $app: { insignia_public_config_v2: { value: { generationHex: generation } } } },
      },
      routes: { root_url: options.market?.root ?? '/' },
      localization: {
        country: { iso_code: options.market?.country ?? 'US' },
        market: { id: options.market?.marketId ?? '42' },
      },
      request: { locale: { iso_code: 'en' }, design_mode: false },
    },
  });
  const translations: Record<string, string> = options.locale
    ? flattenLocale(JSON.parse(await readFile(new URL(`locales/${options.locale}.json`, source), 'utf8')))
    : {
        'insignia.customise': "Customise it's",
        'insignia.sold_out': 'Sold out & gone',
        'insignia.cart_review.label': 'Review customized items',
        'insignia.cart_review.edit_label': 'Edit customized items',
        'insignia.cart_review.message': 'Customized items changed & need review.',
        'insignia.cart_review.renew_label': 'Renew prices',
        'insignia.cart_review.expired_message': 'Customization prices expired.',
        'insignia.cart_review.context_message': 'Country or currency changed.',
        'insignia.cart_review.country_message': 'Items not confirmed for this country.',
        'insignia.cart_review.country_updating_message': 'Updating items for this country.',
        'insignia.cart_review.country_renew_label': 'Confirm items',
        'insignia.cart_review.unsupported_message': 'Not available for this country & currency; remove them.',
        'insignia.cart_review.company_message': 'Not available for a company & its buyers; remove them.',
        'insignia.cart_review.renew_failed_message': 'Prices could not be renewed.',
        'insignia.cart_review.line_label': 'Customized',
        'insignia.cart_review.line_review_label': 'Customized · needs review',
      };
  engine.registerFilter('t', (key: unknown) => {
    assert.ok(typeof key === 'string' && key in translations, `unexpected translation key ${String(key)}`);
    const value = translations[key as string] ?? '';
    return key.endsWith('_html') ? value : shopifyTranslationEscape(value);
  });
  const values: Record<string, unknown> = {
    ...(options.cart ? { cart: options.cart } : {}),
    product: {
      id: '111',
      ...(options.available === undefined ? {} : { available: options.available }),
      variants: [{ id: '101' }, { id: '102', available: false }, { id: '103', available: true }],
      metafields: { $app: mode ? { insignia_policy_v2: { value: `${generation}:1:${mode}` } } : {} },
    },
    block: {
      shopify_attributes: 'data-shopify-editor-block="synthetic"',
      settings: {
        proxy_prefix: 'insignia',
        auto_placement: true,
        button_label: options.buttonLabel ?? 'Customise & draw',
        button_style: 'auto',
        button_width: 'theme',
        override_radius: false,
        override_border: false,
        button_spacing: 0,
      },
    },
  };
  if (options.noProduct) delete values.product;
  const render = async (name: string) => {
    const template = (await readFile(new URL(`blocks/${name}.liquid`, source), 'utf8')).replace(
      /{% schema %}[\s\S]*?{% endschema %}/g,
      '',
    );
    const result: unknown = await engine.parseAndRender(template, values);
    assert.equal(typeof result, 'string');
    return String(result);
  };
  return `${manual ? await render('customize') : ''}${await render('cart-repair')}`;
}

async function browserFixture(t: TestContext, plugins: Plugin[] = []) {
  const server = await createStorefrontTestServer({
    plugins,
    server: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto(`http://127.0.0.1:${serverPort(server.httpServer)}`);
  return page;
}

test('rendered theme Liquid retains valid attributes and native Customise placement across Shopify snippet comments', async (t) => {
  const html = await renderTheme(t, 'required');
  const page = await browserFixture(t);
  await page.evaluate(
    (markup) =>
      document.body.insertAdjacentHTML(
        'beforeend',
        `
    <section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button name="add" type="submit" class="button">Buy</button></form></product-form-component></section>${markup}`,
      ),
    html,
  );
  const integration = page.locator('insignia-theme-integration');
  assert.equal(await integration.getAttribute('auto-placement'), 'true');
  assert.equal(await integration.getAttribute('proxy-base'), '/apps/insignia');
  assert.equal(await integration.getAttribute('unavailable-variant-ids'), '102');
  assert.equal(await page.locator('insignia-buyer[data-insignia-auto]').getAttribute('unavailable-variant-ids'), '102');
  assert.equal(await integration.getAttribute('trigger-label'), 'Customise & draw');
  assert.equal(await integration.getAttribute('known-required'), '');
  await page.getByRole('button', { name: 'Customise & draw', exact: true }).waitFor();
  assert.equal(await page.locator('button[name=add]').isVisible(), false);
  assert.equal((await page.locator('body').innerText()).includes('auto-placement='), false);
});

test('rendered manual block remains available for required publications despite snippet wrapper comments', async (t) => {
  const html = await renderTheme(t, 'required', true);
  const page = await browserFixture(t);
  await page.evaluate(
    (markup) =>
      document.body.insertAdjacentHTML(
        'beforeend',
        `<section id="manual-section"><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button type="submit" name="add">Buy</button></form></product-form-component>${markup}</section>`,
      ),
    html,
  );
  assert.equal(await page.locator('insignia-buyer:not([data-insignia-auto])').count(), 1);
  assert.equal(
    await page.locator('insignia-buyer:not([data-insignia-auto])').getAttribute('unavailable-variant-ids'),
    '102',
  );
  await page.getByRole('button', { name: 'Customise & draw', exact: true }).waitFor();
  assert.equal(await page.locator('insignia-buyer[data-insignia-auto]').count(), 0);
  assert.equal(await page.locator('button[name=add]').isVisible(), false);
});

test('rendered draft-only and retained optional products keep ordinary purchase controls', async (t) => {
  for (const mode of [null, 'optional'] as const) {
    const html = await renderTheme(t, mode, true);
    const page = await browserFixture(t);
    await page.route('**/apps/insignia/v1/eligibility?*', (route) =>
      route.fulfill(eligibilityAnswer(route.request().url(), () => false)),
    );
    const checked = page.waitForResponse((response) => response.url().includes('/eligibility?'));
    await page.evaluate(
      (markup) =>
        document.body.insertAdjacentHTML(
          'beforeend',
          `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button name="add" type="submit">Buy normally</button></form></product-form-component>${markup}</section>`,
        ),
      html,
    );
    await checked;
    assert.equal(await page.locator('insignia-theme-integration').getAttribute('known-required'), null);
    assert.equal(await page.locator('insignia-buyer').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Buy normally', exact: true }).isVisible(), true);
  }
});

test('Shopify localization redirect keeps required purchase controls hidden and opens Customise in the new context', async (t) => {
  // This USD fixture qualifies US only. BE changes currency and ES changes Market.
  const markets = [
    { root: '/', country: 'PH', marketId: '7', currency: 'USD', supported: false },
    { root: '/en-us', country: 'US', marketId: '42', currency: 'USD', supported: true },
    { root: '/en-be', country: 'BE', marketId: '42', currency: 'EUR', supported: false },
    { root: '/en-es/', country: 'ES', marketId: '8', currency: 'USD', supported: false },
  ];
  const config: BuyerConfig = {
    version: 'm7-config-v1',
    productId: '111',
    title: 'Market fixture shirt',
    shopCurrency: 'USD',
    revisionId: 'r1',
    contentHash: 'a'.repeat(64),
    ready: true,
    methods: [{ id: 'print', label: 'Print' }],
    placements: [
      { id: 'front', label: 'Front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: false },
    ],
    steps: [{ id: 'small', label: 'Small' }],
    options: [],
    decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '250' }],
    variants: [
      {
        id: '101',
        label: 'Blue M',
        available: true,
        selectedOptions: [
          { name: 'Color', value: 'Blue' },
          { name: 'Size', value: 'M' },
        ],
        baseUnitMinor: '1000',
      },
    ],
    geometry: {
      version: 'm5-geometry-v1',
      views: [
        {
          id: 'front',
          image: { revisionId: 'photo', width: 1000, height: 1000 },
          variantImages: [],
          placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
        },
      ],
      steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 50, height: 50 } }],
    },
    imageUrls: { photo: 'https://preview.example/photo.jpg' },
  };
  const path = ({ root }: StorefrontMarket) => `${root.replace(/\/$/, '')}/products/shirt`;
  const documents = new Map<string, string>();
  for (const market of markets) {
    const root = market.root.replace(/\/$/, '');
    const markup = await renderTheme(t, 'required', market.country !== 'ES', { market });
    documents.set(
      path(market),
      `<!doctype html><html lang="en"><head><script async src="/insignia-storefront.js"></script></head><body>
      <form action="/localization" method="post"><label>Country <select name="country_code">
        ${markets.map(({ country }) => `<option value="${country}"${country === market.country ? ' selected' : ''}>${country}</option>`).join('')}
      </select></label><button>Change country</button></form>
      <section id="required"><product-form-component data-product-id="111"><form action="${root}/cart/add">
        <input name="id" value="101"><button type="submit" name="add">Add to cart</button>
        <div class="shopify-payment-button"><button type="button">Buy it now</button></div>
      </form></product-form-component>${markup}</section>
      <section id="ordinary"><form action="${root}/cart/add"><input name="product-id" value="222">
        <button type="submit" name="add">Add ordinary product</button>
        <div class="shopify-payment-button"><button type="button">Buy ordinary product now</button></div>
      </form></section>
      </body></html>`,
    );
  }
  const page = await browserFixture(t, [
    selectedFrameAssets(),
    {
      name: 'shopify-localization-fixture',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          // Shopify owns the selector POST and redirects to a freshly rendered product document.
          if (request.method === 'POST' && request.url === '/localization') {
            let body = '';
            request.setEncoding('utf8');
            request.on('data', (chunk: string) => {
              body += chunk;
            });
            request.on('end', () => {
              const country = new URLSearchParams(body).get('country_code');
              const market = markets.find((candidate) => candidate.country === country);
              if (!market) return response.writeHead(400).end();
              response.writeHead(303, { Location: path(market) }).end();
            });
            return;
          }
          const html = documents.get(request.url ?? '');
          if (!html) return next();
          response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
        });
      },
    },
  ]);
  page.setDefaultTimeout(5000);
  const origin = new URL(page.url()).origin;
  const photo = await readFile(
    new URL('../../../frontend/admin/examples/admin/support/assets/legacy-catalog/hoodie-front.jpg', import.meta.url),
  );
  await page.route('https://preview.example/photo.jpg', (route) =>
    route.fulfill({ contentType: 'image/jpeg', body: photo }),
  );
  const requests: string[] = [];
  const cartReads: string[] = [];
  const cartWrites: string[] = [];
  const buyerWrites: string[] = [];
  const pageErrors: string[] = [];
  let documentNavigations = 0;
  page.on('pageerror', (error) => pageErrors.push(error.message));
  // Documents only: an open Designer also adds a history entry of the same page.
  page.on('request', (request) => {
    if (request.isNavigationRequest() && !request.redirectedFrom() && request.frame() === page.mainFrame())
      documentNavigations++;
  });
  page.on('request', (request) => {
    if (request.method() !== 'GET' && request.url().startsWith(origin) && request.url().includes('/apps/insignia/'))
      buyerWrites.push(request.url());
  });
  await page.route('**/cart/add*', (route) => {
    cartWrites.push(route.request().url());
    return route.abort();
  });
  for (const market of markets) {
    const root = market.root.replace(/\/$/, '');
    await page.route(`${origin}${root}/cart.js`, (route) => {
      cartReads.push(root);
      return route.fulfill({ json: { items: [], attributes: {}, currency: market.currency } });
    });
    await page.route(`${origin}${root}/apps/insignia/v1/eligibility?*`, (route) =>
      route.fulfill(eligibilityAnswer(route.request().url(), () => false)),
    );
    await page.route(`${origin}${root}/apps/insignia/v1/config?*`, (route) => {
      const { searchParams } = new URL(route.request().url());
      requests.push(`${searchParams.get('productId')}:${searchParams.get('country')}:${searchParams.get('marketId')}`);
      return market.supported &&
        searchParams.get('productId') === '111' &&
        searchParams.get('country') === market.country &&
        searchParams.get('marketId') === market.marketId
        ? route.fulfill({ json: config })
        : route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET' } });
    });
    await page.route(`${origin}${root}/apps/insignia/v1/sessions?*`, (route) =>
      route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }),
    );
  }
  await page.goto(`${origin}/products/shirt`);
  for (const market of markets) {
    const navigationsBeforeSwitch = documentNavigations;
    if (market.country !== 'PH') {
      await page.getByLabel('Country').selectOption(market.country);
      await page.getByRole('button', { name: 'Change country' }).click();
      await page.waitForURL(`${origin}${path(market)}`);
      assert.equal(documentNavigations, navigationsBeforeSwitch + 1);
    }
    await page.waitForFunction(() => !!customElements.get('insignia-theme-integration'));
    const required = page.locator('#required');
    const navigationsBeforeCustomise = documentNavigations;
    const buyerWritesBeforeCustomise = buyerWrites.length;
    await required.getByRole('button', { name: 'Customise & draw' }).click();
    const dialog = page.locator('dialog:modal');
    if (market.supported) {
      await required.locator('button[slot="trigger"][aria-busy="true"]').waitFor({ state: 'hidden' });
      assert.deepEqual(
        {
          addToCartVisible: await required.locator('button[name="add"]').isVisible(),
          buyItNowVisible: await required.locator('.shopify-payment-button').isVisible(),
          configRead: requests.includes(`111:${market.country}:${market.marketId}`),
          designerOpen: await dialog.locator('iframe[srcdoc]').isVisible(),
        },
        { addToCartVisible: false, buyItNowVisible: false, configRead: true, designerOpen: true },
      );
      await dialog.frameLocator('iframe[srcdoc]').locator('.app').waitFor();
    } else {
      await dialog
        .getByText(
          "Customization isn't available for your country or currency. We didn't change your cart. Try another country or currency if this store offers one.",
          {
            exact: true,
          },
        )
        .waitFor();
      assert.equal(
        await dialog.locator('iframe').count(),
        0,
        'unsupported storefront context stops before the Designer',
      );
      assert.ok(requests.includes(`111:${market.country}:${market.marketId}`));
      assert.equal(
        buyerWrites.length,
        buyerWritesBeforeCustomise,
        'unsupported contexts do not create a buyer session or request a quote',
      );
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await required.locator('button[name="add"]').isVisible(), false);
    assert.equal(await required.locator('.shopify-payment-button').isVisible(), false);
    assert.equal(await page.getByRole('button', { name: 'Add ordinary product' }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Buy ordinary product now' }).isVisible(), true);
    assert.ok(cartReads.includes(market.root.replace(/\/$/, '')), 'cart repair reads the localized cart');
    assert.equal(page.url(), `${origin}${path(market)}`, 'Customise leaves the product page in place');
    assert.equal(documentNavigations, navigationsBeforeCustomise, 'Customise never reloads the document');
    assert.deepEqual(cartWrites, []);
  }
  assert.deepEqual(pageErrors, []);
});

/** One structurally exact v3 line carrier (variant 101); the storefront decodes but never verifies it. */
function v3Line(context: {
  currency?: string;
  country?: string;
  marketId?: string;
  validThroughDay: number;
  set?: number;
}) {
  return (
    lineCarriers([{ variantId: '101', unitMinor: '1745' }], {
      currency: context.currency ?? 'USD',
      country: context.country ?? 'US',
      marketId: context.marketId ?? '42',
      validThroughDay: context.validThroughDay,
      set: context.set ?? 1,
    }).carriers[0] ?? ''
  );
}
const utcDay = () => Math.floor(Date.now() / 86400000);

/** What the server answers for the customized line of the renewal tests. */
const quoteId = '11111111-1111-4111-8111-111111111111';
const group = {
  productId: '111',
  configRevisionId: 'revision',
  revisionContentHash: 'a'.repeat(64),
  design: {
    placements: [
      { placementId: 'front', methodId: 'print', stepId: 'small', artwork: { kind: 'deferred', intentId: 'i' } },
    ],
    options: [],
  },
  variants: [{ variantId: '101', quantity: 1 }],
};

test('cart repair ignores native quantity edits and prompts only when a line loses its signed price', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  let line = {
    product_id: 111,
    quantity: 1,
    original_price: 1745,
    properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
  };
  let extra: (typeof line)[] = [];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items: [line, ...extra] } }));
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  // Nothing to review: the entry only offers to change the customized items.
  const trigger = repair.getByRole('button', { name: 'Edit customized items', exact: true });
  await trigger.waitFor();
  // Light DOM lets the theme's own button styles apply to the trigger.
  assert.equal(await trigger.evaluate((button) => button.classList.contains('button')), true);
  const message = repair.getByText('Customized items changed & need review.');
  assert.equal(await message.isVisible(), false);

  // A native theme quantity change keeps the per-line authorization and price: no notice, no Insignia call.
  line = { ...line, quantity: 2 };
  const changed = page.waitForResponse((response) => response.url().endsWith('/cart.js'));
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await changed;
  await page.waitForTimeout(200);
  assert.equal(await message.isVisible(), false);

  // A line that no longer shows its signed unit price (e.g. altered or stale) needs review.
  line = { ...line, original_price: 995 };
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await message.waitFor();
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).waitFor();
  assert.equal(await trigger.count(), 0);
  const notice = repair.getByRole('status');
  assert.equal(await notice.evaluate((element) => getComputedStyle(element).position), 'fixed');

  // A repaired, re-signed line clears the prompt.
  line = {
    ...line,
    original_price: 1745,
    properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
  };
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await message.waitFor({ state: 'hidden' });
  assert.equal(await notice.evaluate((element) => getComputedStyle(element).position), 'static');
  await trigger.waitFor();

  // Checkout accepts one signed set per cart: a correctly priced line from another acceptance needs review.
  extra = [{ ...line, properties: { _insignia_line_v3: v3Line({ set: 2, validThroughDay: utcDay() + 2 }) } }];
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await message.waitFor();
  // Removing that line with the theme control leaves one valid set: the prompt clears without any Insignia call.
  extra = [];
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await message.waitFor({ state: 'hidden' });
});

/** Two customized products that both need review: their lines lost the signed unit price. */
const reviewLine = (product_id: number) => ({
  product_id,
  quantity: 1,
  original_price: 995,
  properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
});
const reviewedProducts = (repair: Locator) =>
  repair.locator('insignia-buyer').evaluateAll((buyers) => buyers.map((buyer) => buyer.getAttribute('product-id')));

test('on a product page the cart entry opens that product, not the newest line in the cart', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const signed = (product_id: number) => ({ ...reviewLine(product_id), original_price: 1745 });
  let items = [signed(222), signed(111)];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items } }));
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByRole('button', { name: 'Edit customized items', exact: true }).waitFor();
  assert.deepEqual(await reviewedProducts(repair), ['111']);
  // A line that needs review still comes first, whatever the page.
  items = [reviewLine(222), signed(111)];
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).waitFor();
  assert.deepEqual(await reviewedProducts(repair), ['222']);
});

test('removing the reviewed product with the theme control leaves one review entry, for the product still in the cart', async (t) => {
  const html = await renderTheme(t, null, false, { noProduct: true });
  const page = await browserFixture(t);
  let items = [reviewLine(222), reviewLine(111)];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items } }));
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  const trigger = repair.getByRole('button', { name: 'Review customized items', exact: true });
  await trigger.waitFor();
  assert.deepEqual(await reviewedProducts(repair), ['222']);
  await trigger.focus();

  items = [reviewLine(111)];
  // A later cart change must not add an entry either.
  for (let change = 0; change < 3; change++) {
    await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
    await repair.locator('insignia-buyer[product-id="111"]').first().waitFor({ state: 'attached' });
    await page.waitForTimeout(200);
    assert.deepEqual(await reviewedProducts(repair), ['111']);
    assert.equal(
      await trigger.evaluate((button) => button === document.activeElement),
      true,
      'focus stays on the entry',
    );
  }
});

/** The review Designer of product 222 open over a cart that `setItems` changes behind it. */
async function openReviewDesigner(t: TestContext) {
  const html = await renderTheme(t, null, false, { noProduct: true });
  const page = await browserFixture(t, [selectedFrameAssets()]);
  let items = [reviewLine(222), reviewLine(111)];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items, attributes: {}, currency: 'USD' } }));
  // Any review Designer will do; the one for an unsupported context needs no session.
  await page.route('**/apps/insignia/v1/**', (route) =>
    route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } }),
  );
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).click();
  const close = page.frameLocator('iframe:not([hidden])').getByRole('button', { name: 'Close', exact: true });
  await close.waitFor({ timeout: 30_000 });
  const setItems = async (next: typeof items) => {
    items = next;
    const read = page.waitForResponse((response) => response.url().endsWith('/cart.js'));
    await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
    await read;
    await page.waitForTimeout(200);
  };
  return { page, repair, close, setItems };
}

test('a cart change behind an open review Designer keeps it open and moves the entry on once it closes', async (t) => {
  const { page, repair, close, setItems } = await openReviewDesigner(t);
  await setItems([reviewLine(111)]);
  assert.deepEqual(await reviewedProducts(repair), ['222'], 'the open Designer keeps its own entry');
  assert.equal(await close.isVisible(), true);

  await close.click();
  await repair.locator('insignia-buyer[product-id="111"]').waitFor({ state: 'attached' });
  assert.deepEqual(await reviewedProducts(repair), ['111']);
  assert.equal(await page.locator('dialog').count(), 0, 'the replaced entry leaves no Designer behind');
  assert.equal(
    await repair
      .getByRole('button', { name: 'Review customized items', exact: true })
      .evaluate((button) => button === document.activeElement),
    true,
  );
});

test('a cart emptied behind an open review Designer keeps it open and removes the entry once it closes', async (t) => {
  const { page, repair, close, setItems } = await openReviewDesigner(t);
  await setItems([]);
  assert.deepEqual(await reviewedProducts(repair), ['222'], 'the open Designer keeps its own entry');
  assert.equal(await close.isVisible(), true);
  await close.click();
  await repair.locator('insignia-buyer').waitFor({ state: 'detached' });
  assert.equal(await page.locator('dialog').count(), 0, 'the removed entry leaves no Designer behind');
});

test('the embed marks a cart with no designed line clean, so cart repair skips its first read and reads after any cart change', async (t) => {
  const designedProperties = { _insignia_line_v3: 'carrier' };
  const carts: Record<'empty' | 'ordinary' | 'designed' | 'legacyMember' | 'leftoverQuote', ThemeCart> = {
    empty: { item_count: 0, items: [], attributes: {} },
    ordinary: { item_count: 2, items: [{ properties: { gift: 'yes' } }, { properties: {} }], attributes: {} },
    designed: { item_count: 2, items: [{ properties: {} }, { properties: designedProperties }], attributes: {} },
    legacyMember: { item_count: 1, items: [{ properties: { _insignia_member_v2: 'm' } }], attributes: {} },
    leftoverQuote: { item_count: 0, items: [], attributes: { _insignia_quote_v2: 'stale' } },
  };
  const clean = async (cart: ThemeCart) =>
    /<insignia-cart-repair cart-clean /.test(await renderTheme(t, null, false, { cart }));
  assert.equal(await clean(carts.empty), true);
  assert.equal(await clean(carts.ordinary), true, 'ordinary lines need no repair');
  assert.equal(await clean(carts.designed), false);
  assert.equal(await clean(carts.legacyMember), false);
  assert.equal(await clean(carts.leftoverQuote), false, 'a leftover quote attribute is still cleared');

  const page = await browserFixture(t);
  let reads = 0;
  let items: unknown[] = [];
  await page.route('**/cart.js', (route) => {
    reads++;
    return route.fulfill({ json: { items, currency: 'USD' } });
  });
  await page.route(/\/cart\/(?:add|change)\.js$/, (route) => route.fulfill({ json: {} }));
  await page.evaluate(
    async (markup) => {
      document.body.insertAdjacentHTML('beforeend', markup);
      await customElements.whenDefined('insignia-cart-repair');
    },
    await renderTheme(t, null, false, { cart: carts.empty }),
  );
  await page.waitForTimeout(300);
  assert.equal(reads, 0, 'an empty cart is not read');

  // The theme adds a line without a reload (here a designed line that lost its signed price): repair reads and runs.
  items = [
    {
      product_id: 111,
      quantity: 1,
      original_price: 995,
      properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
    },
  ];
  await page.evaluate(() => fetch('/cart/add.js', { method: 'POST', body: '{}' }));
  await page.getByRole('button', { name: 'Review customized items', exact: true }).waitFor();
  assert.equal(reads, 1);

  // Started late (the bootstrap defers it where Insignia is not needed at once): a cart change the theme made before
  // the element connected is still read.
  const freshPage = async () => {
    const fresh = await required(page.context().browser()).newPage();
    await fresh.goto(page.url());
    return fresh;
  };
  const late = await freshPage();
  let lateReads = 0;
  await late.route('**/cart.js', (route) => {
    lateReads++;
    return route.fulfill({ json: { items: [], currency: 'USD' } });
  });
  await late.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await late.evaluate(() =>
    fetch('/cart/change.js', { method: 'POST', body: '{}' }).then((response) => response.text()),
  );
  await late.waitForFunction(() =>
    performance.getEntriesByType('resource').some((entry) => entry.name.endsWith('/cart/change.js')),
  );
  const read = late.waitForResponse((response) => response.url().endsWith('/cart.js'), { timeout: 5000 });
  await late.evaluate(
    (markup) => document.body.insertAdjacentHTML('beforeend', markup),
    await renderTheme(t, null, false, { cart: carts.ordinary }),
  );
  await read;
  assert.equal(lateReads, 1);

  // A designed line in the rendered cart is read at once, as before.
  const designed = await freshPage();
  const designedRead = designed.waitForResponse((response) => response.url().endsWith('/cart.js'));
  await designed.evaluate(
    (markup) => document.body.insertAdjacentHTML('beforeend', markup),
    await renderTheme(t, null, false, { cart: carts.designed }),
  );
  await designedRead;
});

test('a clean cart hint is not trusted after this element read the cart, or on a page from the history', async (t) => {
  const clean = await renderTheme(t, null, false, { cart: { item_count: 0, items: [], attributes: {} } });
  const page = await browserFixture(t);
  let reads = 0;
  await page.route('**/cart.js', (route) => {
    reads++;
    return route.fulfill({ json: { items: [], currency: 'USD' } });
  });
  await page.evaluate(async (markup) => {
    document.body.insertAdjacentHTML('beforeend', markup);
    await customElements.whenDefined('insignia-cart-repair');
  }, clean);
  await page.waitForTimeout(200);
  assert.equal(reads, 0);
  // An Insignia cart event (it leaves no theme cart request behind) reads; once read, a reconnect reads again.
  const firstRead = page.waitForResponse((response) => response.url().endsWith('/cart.js'), { timeout: 5000 });
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await firstRead;
  assert.equal(reads, 1);
  const reread = page.waitForResponse((response) => response.url().endsWith('/cart.js'), { timeout: 5000 });
  await page.evaluate(() => {
    const repair = document.querySelector('insignia-cart-repair');
    if (!repair) throw new Error('Missing cart repair');
    repair.remove();
    document.body.append(repair);
  });
  await reread;
  assert.equal(reads, 2);

  // Back to this page: the history may show the document as it was rendered with an older cart.
  const start = page.url();
  await page.goto(new URL('/?elsewhere', start).href);
  await page.goBack();
  assert.equal(
    await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type),
    'back_forward',
  );
  const historyRead = page.waitForResponse((response) => response.url().endsWith('/cart.js'), { timeout: 5000 });
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), clean);
  await historyRead;
  assert.equal(reads, 3);
});

test('cart page marks each customized line and offers review above checkout, not after the footer', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const designed = {
    product_id: 111,
    variant_id: 101,
    quantity: 1,
    original_price: 1745,
    properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) } as Record<string, unknown>,
  };
  // The same variant bought plainly, and another product: neither is marked.
  const plain = { product_id: 111, variant_id: 101, quantity: 1, original_price: 995, properties: {} };
  const other = { product_id: 222, variant_id: 202, quantity: 1, original_price: 500, properties: {} };
  let items = [designed, plain, other];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items } }));
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  // Dawn-style cart page: image and title links per row, checkout in its own group, then the theme footer. A closed
  // cart drawer comes first in the document; its checkout is laid out but `visibility: hidden` and must be skipped.
  const rows = () =>
    `<form action="/cart" id="cart"><table><tbody>${[
      ['101', 'Tee'],
      ['101', 'Tee'],
      ['202', 'Cap'],
    ]
      .map(
        ([variant, title]) =>
          `<tr class="cart-item"><td><a href="/products/x?variant=${variant}"><img alt=""></a></td>` +
          `<td><a href="/products/x?variant=${variant}">${title}</a><dl><dd>Color: Ice</dd></dl></td></tr>`,
      )
      .join('')}</tbody></table></form>`;
  await page.evaluate(
    ({ markup, cart }) => {
      history.replaceState(null, '', '/cart');
      document.body.insertAdjacentHTML(
        'beforeend',
        `<cart-drawer class="drawer"><div class="drawer__inner" style="visibility: hidden">` +
          `<div class="cart__ctas" id="drawer-ctas"><button type="submit" name="checkout" id="CartDrawer-Checkout">` +
          `Check out</button></div></div></cart-drawer>` +
          `<cart-items>${cart}</cart-items><div class="cart__footer"><div class="cart__ctas" id="page-ctas">` +
          `<button type="submit" name="checkout" id="checkout" form="cart">Check out</button></div></div>` +
          `<footer>Shop footer</footer>${markup}`,
      );
    },
    { markup: html, cart: rows() },
  );
  const markers = page.locator('cart-items .insignia-cart-line-marker');
  await markers.first().waitFor();
  assert.deepEqual(await markers.allTextContents(), ['Customized']);
  assert.equal(
    await page
      .locator('tr.cart-item')
      .nth(0)
      .locator('a', { hasText: 'Tee' })
      .evaluate((link) => link.nextElementSibling?.textContent),
    'Customized',
  );

  // The review entry sits right above the checkout group, before checkout and the footer in reading/tab order.
  const trigger = page.getByRole('button', { name: /^(Edit|Review) customized items$/ });
  await trigger.waitFor();
  assert.equal(await trigger.textContent(), 'Edit customized items');
  assert.equal(
    await page.evaluate(() => document.querySelector('#page-ctas')?.previousElementSibling?.className),
    'insignia-cart-review',
  );
  assert.equal(
    await trigger.evaluate((button) => {
      const checkout = document.querySelector('#checkout');
      return !!checkout && !!(button.compareDocumentPosition(checkout) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
    true,
  );
  assert.equal(await page.locator('cart-drawer .insignia-cart-review').count(), 0);
  await page.locator('#checkout').focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await trigger.evaluate((button) => button === document.activeElement), true);

  // A theme re-render of the cart rows drops the marker; it is restored without another cart request.
  await page.evaluate((cart) => {
    const list = document.querySelector('cart-items');
    if (list) list.innerHTML = cart;
  }, rows());
  await markers.first().waitFor();
  assert.deepEqual(await markers.allTextContents(), ['Customized']);

  // A line that lost its signed price says so on the line itself.
  items = [{ ...designed, original_price: 995 }, plain, other];
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await page.locator('cart-items .insignia-cart-line-marker', { hasText: 'needs review' }).waitFor();
  assert.deepEqual(await markers.allTextContents(), ['Customized · needs review']);

  // Its review entry stays reachable in a theme that keeps the checkout column in a stacking context of its own and
  // draws a later section (Horizon: "You may also like") over the bottom of the window.
  await page.locator('.insignia-cart-review[data-needs-review]').waitFor();
  assert.equal(await trigger.textContent(), 'Review customized items');
  await page.addStyleTag({
    content:
      '.cart__footer { position: sticky; top: 0; } footer { position: relative; height: 200vh; background: white; }',
  });
  await trigger.click({ trial: true, timeout: 5_000 });

  // Horizon re-renders by reusing the first remaining child with the same tag name. The entry must not be taken for
  // the theme's own checkout group: it would become the Check out button, and disappear with the last designed line.
  await page.evaluate(() => {
    const footer = document.querySelector('.cart__footer');
    if (!footer) throw new Error('missing cart footer');
    const next = footer.cloneNode() as HTMLElement;
    next.innerHTML =
      '<div class="cart__ctas" id="page-ctas"><button type="submit" name="checkout" id="checkout" form="cart">' +
      'Check out</button></div>';
    for (const child of [...next.children]) {
      const match = [...footer.children].find((element) => element.tagName === child.tagName);
      if (!match) footer.append(child);
      else {
        for (const { name } of [...match.attributes]) match.removeAttribute(name);
        for (const { name, value } of [...child.attributes]) match.setAttribute(name, value);
        match.replaceChildren(...child.childNodes);
        footer.prepend(match);
        while (match.nextSibling) match.nextSibling.remove();
      }
    }
  });
  await trigger.waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('#page-ctas > #checkout').count(), 1);

  // Without customized lines no marker or review entry remains, and checkout does.
  items = [plain, other];
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await trigger.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.insignia-cart-line-marker').count(), 0);
  assert.equal(await page.locator('.insignia-cart-review').count(), 0);
  assert.equal(await page.locator('#checkout').isVisible(), true);
});

test('removing a customized line keeps keyboard focus in the cart, also after re-renders and when the cart is empty', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const names = ['Tee', 'Cap', 'Mug'];
  let items = names.map((_, index) => ({
    product_id: 111 + index,
    variant_id: 101 + index,
    quantity: 1,
    original_price: 1745,
    properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
  }));
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items } }));
  await page.route('**/cart/change.js', (route) => {
    const { variant } = route.request().postDataJSON() as { variant: number };
    items = items.filter((item) => item.variant_id !== variant);
    return route.fulfill({ json: { items } });
  });
  await page.evaluate(
    ({ markup, labels }) => {
      history.replaceState(null, '', '/cart');
      document.body.insertAdjacentHTML(
        'beforeend',
        `<main><div class="shopify-section" id="cart-section"></div></main>${markup}`,
      );
      const section = document.querySelector('#cart-section');
      if (!section) throw new Error('missing section');
      let variants = labels.map((_, index) => 101 + index);
      const show = () => {
        section.innerHTML = variants.length
          ? `<h1>Your cart</h1><cart-items>${variants
              .map(
                (variant) =>
                  `<div><a href="/products/x?variant=${variant}">${labels[variant - 101]}</a>` +
                  `<button type="button" data-remove="${variant}">Remove</button></div>`,
              )
              .join('')}</cart-items><div><button type="submit" name="checkout">Check out</button></div>`
          : '<h1>Your cart is empty</h1><a href="/collections/all">Continue shopping</a>';
      };
      Reflect.set(window, 'renderAgain', show);
      show();
      section.addEventListener('click', async (event) => {
        const variant = Number((event.target as HTMLElement).dataset.remove);
        if (!variant) return;
        await fetch('/cart/change.js', { method: 'POST', body: JSON.stringify({ variant }) });
        variants = variants.filter((value) => value !== variant);
        // The theme fetches and renders the section after the change, some time after Insignia has read the cart.
        setTimeout(show, 300);
      });
    },
    { markup: html, labels: names },
  );
  await page.locator('cart-items .insignia-cart-line-marker').first().waitFor();
  const focusOn = (text: string) =>
    page.waitForFunction((expected) => document.activeElement?.textContent === expected, text, { timeout: 5000 });
  const remove = async (row: number) => {
    const loaded = page
      .waitForResponse(
        (response) => response.url().includes('insignia-cart-focus') || response.url().includes('/cart-focus.ts'),
        { timeout: 1500 },
      )
      .catch(() => undefined);
    await page.locator('[data-remove]').nth(row).focus();
    await loaded;
    await page.keyboard.press('Enter');
  };
  // The next line takes the removed one's place; removing the last one moves to the line before it.
  await remove(0);
  await focusOn('Cap');
  await page.evaluate(() => Reflect.get(window, 'renderAgain')());
  await focusOn('Cap');
  await remove(1);
  await focusOn('Cap');
  await remove(0);
  await focusOn('Your cart is empty');
  assert.equal(await page.locator('.insignia-cart-review').count(), 0);

  // Later re-renders are not a removal: the page's focus is left alone.
  await page.waitForTimeout(5_200);
  await page.evaluate(() => Reflect.get(window, 'renderAgain')());
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
});

test('removing a customized line in a cart drawer outside any section never moves the page behind it', async (t) => {
  const html = await renderTheme(t, null);
  for (const drawerHeading of [true, false]) {
    const page = await browserFixture(t);
    let items = [101, 102].map((variant) => ({
      product_id: variant,
      variant_id: variant,
      quantity: 1,
      original_price: 1745,
      properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
    }));
    await page.route('**/cart.js', (route) => route.fulfill({ json: { items } }));
    await page.route('**/cart/change.js', (route) => {
      const { variant } = route.request().postDataJSON() as { variant: number };
      items = items.filter((item) => item.variant_id !== variant);
      return route.fulfill({ json: { items } });
    });
    await page.evaluate(
      ({ markup, heading }) => {
        document.body.insertAdjacentHTML(
          'beforeend',
          `<main style="height:5000px"><h1>Page behind</h1></main>
          <cart-drawer style="position:fixed;inset:0 0 0 auto;width:300px;background:white"></cart-drawer>${markup}`,
        );
        const drawer = document.querySelector('cart-drawer')!;
        let variants = [101, 102];
        // The theme replaces everything in the drawer, its dialog and cart lines included.
        const show = () => {
          drawer.innerHTML = `<div role="dialog" aria-modal="true">${
            variants.length
              ? `<h2>Your cart</h2><cart-drawer-items><form action="/cart">${variants
                  .map(
                    (variant) =>
                      `<div><a href="/products/x?variant=${variant}">Item ${variant}</a>` +
                      `<button type="button" data-remove="${variant}">Remove</button></div>`,
                  )
                  .join('')}</form></cart-drawer-items>`
              : heading
                ? '<h2>Your cart is empty</h2>'
                : '<p>Your cart is empty</p>'
          }</div>`;
        };
        show();
        drawer.addEventListener('click', async (event) => {
          const variant = Number((event.target as HTMLElement).dataset.remove);
          if (!variant) return;
          await fetch('/cart/change.js', { method: 'POST', body: JSON.stringify({ variant }) });
          variants = variants.filter((value) => value !== variant);
          setTimeout(show, 300);
        });
        window.scrollTo(0, 2000);
      },
      { markup: html, heading: drawerHeading },
    );
    await page.locator('cart-drawer .insignia-cart-line-marker').first().waitFor();
    const remove = async (variant: number) => {
      const control = page.locator(`[data-remove="${variant}"]`);
      await control.focus();
      await page.waitForTimeout(500);
      await page.keyboard.press('Enter');
      await control.waitFor({ state: 'detached' });
    };
    await remove(101);
    await page.waitForFunction(() => document.activeElement?.textContent === 'Item 102');
    await remove(102);
    if (drawerHeading) await page.waitForFunction(() => document.activeElement?.textContent === 'Your cart is empty');
    else {
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true, 'no safe place');
    }
    assert.equal(await page.evaluate(() => window.scrollY), 2000);
  }
});

test('a leftover cart quote without designed lines is cleared unless this tab has an unresolved Insignia write', async (t) => {
  const html = await renderTheme(t, null);
  for (const unresolved of [false, true]) {
    const page = await browserFixture(t);
    const updates: unknown[] = [];
    let attributes: Record<string, string> = { _insignia_quote_v2: 'stale', gift: 'keep' };
    await page.route('**/cart.js', (route) =>
      route.fulfill({ json: { items: [{ product_id: 9, quantity: 1, properties: {} }], attributes } }),
    );
    await page.route('**/cart/update.js', (route) => {
      const body = route.request().postDataJSON() as { attributes: Record<string, string> };
      updates.push(body);
      attributes = { ...attributes, ...body.attributes };
      return route.fulfill({ json: { items: [], attributes } });
    });
    if (unresolved) await page.evaluate(() => sessionStorage.setItem('insignia-cart-unresolved-v2', '1'));
    const loaded = page.waitForResponse((response) => response.url().endsWith('/cart.js'));
    const cleared = unresolved
      ? undefined
      : page.waitForRequest((request) => request.url().endsWith('/cart/update.js'));
    await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
    await loaded;
    if (cleared) {
      await cleared;
      await expectEventually(() => updates.length === 1);
      assert.deepEqual(updates, [{ attributes: { _insignia_quote_v2: '' } }], 'only the stale quote is cleared');
    } else {
      await page.waitForTimeout(300);
      assert.deepEqual(updates, [], 'an unresolved Insignia operation keeps the cart for its own recovery');
    }
    assert.equal(await page.locator('insignia-cart-repair insignia-buyer').count(), 0);
  }
});

test('cart repair names a currency or Market change and repairs in the current storefront context', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  let cart = {
    currency: 'EUR',
    items: [
      {
        product_id: 111,
        quantity: 1,
        original_price: 920,
        properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
      },
    ],
  };
  await page.route('**/cart.js', (route) => route.fulfill({ json: cart }));
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByText('Country or currency changed.').waitFor();
  assert.equal(await repair.getByRole('button', { name: 'Renew prices' }).count(), 0);
  // Designer repair quotes again with the storefront's current country and Market.
  const buyer = repair.locator('insignia-buyer[repair]');
  assert.equal(await buyer.getAttribute('country'), 'US');
  assert.equal(await buyer.getAttribute('market-id'), '42');

  // Same currency, but the signed Market is not the storefront's current Market.
  const [line] = cart.items;
  assert.ok(line);
  cart = {
    currency: 'USD',
    items: [
      {
        ...line,
        original_price: 995,
        properties: { _insignia_line_v3: v3Line({ marketId: '7', validThroughDay: utcDay() - 3 }) },
      },
    ],
  };
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await page.waitForResponse((response) => response.url().endsWith('/cart.js'));
  await repair.getByText('Country or currency changed.').waitFor();
});

test('cart repair says plainly when the current country or Market is not supported and offers removal', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  // An NL-signed line, viewed in a storefront Market the shop's Insignia does not serve (Canada-like).
  const cart = {
    currency: 'EUR',
    items: [
      {
        product_id: 111,
        quantity: 1,
        original_price: 920,
        properties: {
          _insignia_line_v3: v3Line({ currency: 'EUR', country: 'NL', marketId: '7', validThroughDay: utcDay() + 2 }),
        },
      },
    ],
  };
  const configReads: URLSearchParams[] = [];
  const other: string[] = [];
  await page.route('**/cart.js', (route) => route.fulfill({ json: cart }));
  await page.route('**/apps/insignia/v1/**', (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/config')) {
      other.push(url.pathname);
      return route.fulfill({ status: 500, json: {} });
    }
    configReads.push(url.searchParams);
    return route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } });
  });
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByText('Not available for this country & currency; remove them.').waitFor();
  assert.equal(await repair.getByText('Country or currency changed.').count(), 0);
  assert.equal(await repair.getByRole('button', { name: 'Review customized items', exact: true }).count(), 1);
  // The storefront's own country and Market decide support; nothing private is read or started.
  assert.equal(configReads[0]?.get('productId'), '111');
  assert.equal(configReads[0]?.get('country'), 'US');
  assert.equal(configReads[0]?.get('marketId'), '42');
  assert.deepEqual(other, []);
});

test('cart repair shows the context wording at once, asks support once per context and retries a failed read', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const cart = {
    currency: 'EUR',
    items: [
      {
        product_id: 111,
        quantity: 1,
        original_price: 920,
        properties: {
          _insignia_line_v3: v3Line({ currency: 'EUR', country: 'NL', marketId: '7', validThroughDay: utcDay() + 2 }),
        },
      },
    ],
  };
  let cartReads = 0;
  let configReads = 0;
  let release: (() => void) | undefined;
  await page.route('**/cart.js', (route) => {
    cartReads++;
    return route.fulfill({ json: cart });
  });
  await page.route('**/apps/insignia/v1/config?*', async (route) => {
    configReads++;
    // The first read is rate limited: not an answer, so it must not stick.
    if (configReads === 1)
      return route.fulfill({ status: 429, headers: { 'Retry-After': '60' }, json: { code: 'RATE_LIMITED' } });
    // The second answers late: the notice must not wait for it.
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } });
  });
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByText('Country or currency changed.').waitFor();
  // The wording does not wait for the support read, which follows.
  while (configReads < 1) await page.waitForTimeout(10);
  assert.equal(configReads, 1);
  // Each refresh is awaited before the next, so no load is aborted before its own support check.
  async function refresh() {
    const before = cartReads;
    await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
    while (cartReads === before) await page.waitForTimeout(10);
    // Settle: any support read this load starts reaches the route well within this.
    await page.waitForTimeout(150);
  }
  await refresh();
  // The read is pending; the notice already shows the context wording and keeps its trigger.
  assert.equal(configReads, 2, 'a failed read is asked again');
  assert.equal(await repair.getByText('Country or currency changed.').count(), 1);
  assert.equal(await repair.getByRole('button', { name: 'Review customized items', exact: true }).count(), 1);
  // A refresh while the answer is pending shares it.
  await refresh();
  assert.equal(configReads, 2, 'a pending read is shared');
  release?.();
  await repair.getByText('Not available for this country & currency; remove them.').waitFor();
  assert.equal(await repair.getByText('Country or currency changed.').count(), 0);
  for (let index = 0; index < 3; index++) {
    await refresh();
    assert.equal(await repair.getByText('Not available for this country & currency; remove them.').count(), 1);
  }
  assert.equal(configReads, 2, 'the answer holds for the page lifetime');
});

test('cart repair keeps the context wording when the new country or Market is supported, and asks nothing otherwise', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  let cart = {
    currency: 'USD',
    items: [
      {
        product_id: 111,
        quantity: 1,
        original_price: 995,
        properties: { _insignia_line_v3: v3Line({ marketId: '7', validThroughDay: utcDay() + 2 }) },
      },
    ],
  };
  let configReads = 0;
  await page.route('**/cart.js', (route) => route.fulfill({ json: cart }));
  await page.route('**/apps/insignia/v1/config?*', (route) => {
    configReads++;
    return route.fulfill({ json: {} });
  });
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByText('Country or currency changed.').waitFor();
  // The wording does not wait for the support read, which follows.
  while (configReads < 1) await page.waitForTimeout(10);
  assert.equal(configReads, 1);
  assert.equal(await repair.getByText(/Not available for this country/).count(), 0);
  // A line still valid in this context needs no notice and no context check.
  cart = {
    ...cart,
    items: cart.items.map((item) => ({
      ...item,
      original_price: 1745,
      properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }) },
    })),
  };
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await repair.getByText('Country or currency changed.').waitFor({ state: 'hidden' });
  assert.equal(configReads, 1);
});

test('an expired offer renews in one click at the edited cart quantity and otherwise falls back to Designer repair', async (t) => {
  const html = await renderTheme(t, null);
  // #340: Renew is offered only when the stored session's cart-state calls the set renewable.
  for (const outcome of ['renewed', 'renew-refused', 'not-renewable', 'other-session'] as const) {
    const page = await browserFixture(t);
    let items: Record<string, unknown>[] = [
      { key: 'ordinary', product_id: 9, variant_id: 9, quantity: 1, properties: {} },
      {
        key: 'custom',
        product_id: 111,
        variant_id: 101,
        // Accepted at 1; the buyer raised it with the theme control before the offer expired.
        quantity: 3,
        original_price: 995,
        properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() - 3 }) },
      },
    ];
    const attributes: Record<string, string> = {};
    const renewals: unknown[] = [];
    await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', items, attributes } }));
    await page.route('**/cart/update.js', (route) => {
      const body = route.request().postDataJSON() as {
        updates?: Record<string, number>;
        attributes?: Record<string, string>;
      };
      items = items.filter((item) => body.updates?.[String(item.key)] !== 0);
      Object.assign(attributes, body.attributes);
      return route.fulfill({ json: { currency: 'USD', items, attributes } });
    });
    await page.route('**/cart/add.js', (route) => {
      const body = route.request().postDataJSON() as {
        items: { id: string; quantity: number; properties: Record<string, string> }[];
      };
      for (const item of body.items)
        items.push({ key: 'renewed', product_id: 111, variant_id: Number(item.id), ...item });
      return route.fulfill({ json: { items: body.items } });
    });
    await page.route('**/apps/insignia/v1/cart-state', (route) =>
      outcome === 'other-session'
        ? route.fulfill({
            status: 409,
            json: {
              code: 'REVIEW_REQUIRED',
              message: 'Review',
              requestId: 'r',
              details: { reason: 'NOT_OWNED_EXPIRED' },
            },
          })
        : route.fulfill({
            json: {
              groups: [group],
              quoteId,
              repairRequired: true,
              renewable: outcome !== 'not-renewable',
            },
          }),
    );
    await page.route(`**/apps/insignia/v1/quotes/${quoteId}/renew`, (route) => {
      renewals.push(route.request().postDataJSON());
      if (outcome === 'renew-refused')
        return route.fulfill({ status: 409, json: { code: 'REVIEW_REQUIRED', message: 'Review', requestId: 'r' } });
      return route.fulfill({
        json: {
          quoteId,
          setId: '33333333-3333-4333-8333-333333333333',
          validThroughDay: utcDay() + 2,
          applicationId: '22222222-2222-4222-8222-222222222222',
          buckets: [
            {
              variantId: '101',
              quantity: 1,
              properties: { _insignia_line_v3: v3Line({ set: 2, validThroughDay: utcDay() + 2 }) },
            },
          ],
          desired: [group],
        },
      });
    });
    await page.route('**/apps/insignia/v1/cart-applications/*/confirm', (route) =>
      route.fulfill({ json: { id: '22222222-2222-4222-8222-222222222222', status: 'APPLIED' } }),
    );
    await page.route('**/cart', (route) => route.fulfill({ contentType: 'text/html', body: '<p>Native cart</p>' }));
    await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
    const repair = page.locator('insignia-cart-repair');
    const renew = repair.getByRole('button', { name: 'Renew prices', exact: true });
    // A returning buyer without a stored session cannot renew; the generic Designer repair remains.
    await repair.getByText('Customized items changed & need review.').waitFor();
    assert.equal(await renew.isVisible(), false);

    await page.evaluate(() =>
      localStorage.setItem(
        'insignia-buyer-session:/apps/insignia',
        JSON.stringify({
          capability: 'abc.def',
          sessionId: 's',
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        }),
      ),
    );
    const checked = page.waitForRequest('**/apps/insignia/v1/cart-state');
    await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
    if (outcome === 'not-renewable' || outcome === 'other-session') {
      // A session that cannot renew these lines is not offered Renew: only the Designer review remains.
      await checked;
      await repair.getByText('Customized items changed & need review.').waitFor();
      assert.equal(await renew.isVisible(), false, outcome);
      assert.equal(await repair.getByText('Customization prices expired.').isVisible(), false, outcome);
      assert.deepEqual(renewals, []);
      continue;
    }
    await repair.getByText('Customization prices expired.').waitFor();
    assert.equal(await repair.getByRole('button', { name: 'Review customized items', exact: true }).isVisible(), true);
    assert.deepEqual(renewals, [], 'nothing is renewed before the buyer clicks');
    if (outcome === 'renewed') {
      await Promise.all([page.waitForURL('**/cart'), renew.click()]);
      assert.equal(renewals.length, 1);
      assert.deepEqual(
        items.map((item) => [item.key, item.quantity]),
        [
          ['ordinary', 1],
          ['renewed', 3],
        ],
      );
    } else {
      await renew.click();
      await repair.getByText('Prices could not be renewed.').waitFor();
      assert.equal(await renew.isVisible(), false);
      assert.equal(renewals.length, 1);
      assert.deepEqual(
        items.map((item) => item.key),
        ['ordinary', 'custom'],
        'a refused renewal leaves the cart unchanged',
      );
      assert.equal(
        await repair
          .getByRole('button', { name: 'Review customized items', exact: true })
          .evaluate((button) => document.activeElement === button),
        true,
      );
    }
  }
});

/** A store whose cart page renders the theme for `country`; the cart holds one line signed for the Netherlands (`expired`: days ago). */
async function movedCart(
  t: TestContext,
  options: { path?: string; company?: boolean; free?: boolean; expired?: boolean } = {},
) {
  const customer = options.company ? { 'b2b?': true, name: 'Buyer', current_company: { name: 'Company' } } : undefined;
  const themes = new Map<string, string>();
  for (const country of ['NL', 'DE'])
    themes.set(
      country,
      await renderTheme(t, null, false, { market: { root: '/', country, marketId: '42' }, customer }),
    );
  const page = await browserFixture(t);
  const signedFor = (country: string, set: number) =>
    v3Line({ currency: 'EUR', country, set, validThroughDay: utcDay() + 2 });
  const state = {
    country: 'NL',
    items: [
      { key: 'ordinary', product_id: 9, variant_id: 9, quantity: 1, properties: {} },
      {
        key: options.expired ? 'expired' : 'signed-NL',
        product_id: 111,
        variant_id: 101,
        quantity: 3,
        original_price: 1745,
        properties: {
          _insignia_line_v3: options.expired
            ? v3Line({ currency: 'EUR', country: 'NL', validThroughDay: utcDay() - 3 })
            : signedFor('NL', 1),
        },
      },
    ] as Record<string, unknown>[],
    /** Holds each renewal answer until the test lets it go. */
    answer: async (): Promise<{ status: number; json: unknown } | undefined> => undefined,
    renewals: [] as { country: string }[],
    checkouts: 0,
  };
  /** The Function charges the signed price only where the set was signed for; a free decoration costs the same without it. */
  const cart = () => ({
    currency: 'EUR',
    attributes: {},
    items: state.items.map((item) =>
      item.product_id === 111
        ? { ...item, original_price: options.free || item.key === `signed-${state.country}` ? 1745 : 995 }
        : item,
    ),
  });
  await page.route('**/cart.js', (route) => route.fulfill({ json: cart() }));
  await page.route('**/cart/update.js', (route) => {
    const { updates = {} } = route.request().postDataJSON() as { updates?: Record<string, number> };
    state.items = state.items.filter((item) => updates[String(item.key)] !== 0);
    return route.fulfill({ json: cart() });
  });
  await page.route('**/cart/add.js', (route) => {
    const { items } = route.request().postDataJSON() as { items: { id: string; quantity: number }[] };
    for (const item of items)
      state.items.push({ key: `signed-${state.country}`, product_id: 111, variant_id: Number(item.id), ...item });
    return route.fulfill({ json: { items } });
  });
  await page.route('**/apps/insignia/v1/config?*', (route) => route.fulfill({ json: {} }));
  await page.route('**/apps/insignia/v1/cart-state', (route) =>
    route.fulfill({
      json: { groups: [group], quoteId, repairRequired: !!options.expired, renewable: !!options.expired },
    }),
  );
  await page.route(`**/apps/insignia/v1/quotes/${quoteId}/renew`, async (route) => {
    const { country } = route.request().postDataJSON() as { country: string };
    state.renewals.push({ country });
    const refused = await state.answer();
    if (refused) return route.fulfill(refused);
    const properties = { _insignia_line_v3: signedFor(country, 1 + state.renewals.length) };
    return route.fulfill({
      json: {
        quoteId,
        setId: '33333333-3333-4333-8333-333333333333',
        validThroughDay: utcDay() + 2,
        applicationId: '22222222-2222-4222-8222-222222222222',
        buckets: [{ variantId: '101', quantity: 1, properties }],
        desired: [group],
      },
    });
  });
  await page.route('**/apps/insignia/v1/cart-applications/*/confirm', (route) =>
    route.fulfill({ json: { id: '22222222-2222-4222-8222-222222222222', status: 'APPLIED' } }),
  );
  await page.route('**/checkout', (route) => {
    state.checkouts++;
    return route.fulfill({ contentType: 'text/html', body: '<p>Checkout</p>' });
  });
  const path = options.path ?? '/cart';
  const harness = await (await fetch(page.url())).text();
  await page.route(
    (url) => url.pathname === '/cart' || url.pathname === path,
    (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: harness.replace(
          '</main>',
          `</main><form action="/checkout"><div><button name="checkout">Check out</button></div></form>${themes.get(state.country)}`,
        ),
      }),
  );
  await page.evaluate(() =>
    localStorage.setItem(
      'insignia-buyer-session:/apps/insignia',
      JSON.stringify({
        capability: 'abc.def',
        sessionId: 's',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      }),
    ),
  );
  const repair = page.locator('insignia-cart-review');
  return {
    page,
    state,
    repair,
    confirm: repair.getByRole('button', { name: 'Confirm items', exact: true }),
    review: repair.getByRole('button', { name: 'Review customized items', exact: true }),
    /** The buyer opens the page with this country chosen. */
    visit: async (country: string) => {
      state.country = country;
      await page.goto(new URL(path, page.url()).href);
    },
    /** The cart page as it is once its line is signed for this country. */
    settled: async (country: string) => {
      await page.getByRole('button', { name: 'Edit customized items', exact: true }).waitFor();
      assert.deepEqual(
        state.items.map((item) => [item.key, item.quantity]),
        [
          ['ordinary', 1],
          [`signed-${country}`, 3],
        ],
      );
    },
  };
}

test('a cart moved to another country and back is confirmed by itself and holds checkout meanwhile', async (t) => {
  const { page, state, repair, confirm, review, visit, settled } = await movedCart(t);
  await visit('NL');
  await settled('NL');
  assert.deepEqual(state.renewals, []);

  let release = () => {};
  const held = new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
  });
  state.answer = () => held;
  await visit('DE');
  await repair.getByText('Updating items for this country.').waitFor();
  assert.equal(await review.isVisible(), false, 'the Designer stays shut while the lines are replaced');
  assert.equal(await confirm.isVisible(), false);
  // Held buttons say so to assistive technology, and a press changes the live region's text, so it is spoken again.
  const checkout = page.getByRole('button', { name: 'Check out' });
  const message = repair.getByRole('paragraph');
  assert.equal(await checkout.getAttribute('aria-disabled'), 'true');
  assert.equal(await repair.getAttribute('role'), 'status');
  const spoken = [await message.textContent()];
  for (let press = 0; press < 2; press++) {
    // Playwright waits for a button that is aria-disabled; a buyer does not.
    await checkout.click({ force: true });
    spoken.push(await message.textContent());
  }
  assert.deepEqual(spoken, [
    'Updating items for this country.',
    'Updating items for this country.\u00a0',
    'Updating items for this country.',
  ]);
  assert.equal(state.checkouts, 0, 'the old lines would be refused');
  release();
  await settled('DE');
  assert.deepEqual(state.renewals, [{ country: 'DE' }]);
  // The page was loaded again, so a theme that renders its cart on the server shows the new lines.
  await visit('DE');
  await settled('DE');
  assert.equal(state.renewals.length, 1);

  // Straight back: a page that flips its country cannot renew and reload forever, so the buyer starts this one.
  await visit('NL');
  await repair.getByText('Items not confirmed for this country.').waitFor();
  assert.equal(state.renewals.length, 1);
  await confirm.click();
  await settled('NL');
  assert.deepEqual(state.renewals, [{ country: 'DE' }, { country: 'NL' }]);

  // Later it runs by itself again.
  await page.evaluate(() => {
    const key = 'insignia-cart-move-v1';
    sessionStorage.setItem(key, JSON.stringify({ ...JSON.parse(sessionStorage.getItem(key) ?? '{}'), at: 0 }));
  });
  await visit('DE');
  await settled('DE');
  assert.equal(state.renewals.length, 3);
  await page.getByRole('button', { name: 'Check out' }).click();
  await page.waitForURL('**/checkout**');
});

test('a country change the server refuses goes to the Designer, and an unanswered one can be tried once more', async (t) => {
  const { state, repair, confirm, review, visit } = await movedCart(t);
  const refusal = (status: number, code: string) => async () => ({
    status,
    json: { code, message: code, requestId: 'r' },
  });
  const signed = state.items;
  state.answer = refusal(503, 'UNAVAILABLE');
  await visit('DE');
  await repair.getByText('Items not confirmed for this country.').waitFor();
  assert.equal(await review.isVisible(), true);
  await confirm.click();
  await repair.getByText('Country or currency changed.').waitFor();
  assert.equal(await confirm.isVisible(), false);
  assert.equal(await review.evaluate((button) => document.activeElement === button), true);
  assert.equal(state.renewals.length, 2);

  // A price differs in the new country: the review is the only way, also after a reload.
  const refused = await movedCart(t);
  refused.state.answer = refusal(409, 'REVIEW_REQUIRED');
  for (let visits = 0; visits < 2; visits++) {
    await refused.visit('DE');
    await refused.repair.getByText('Country or currency changed.').waitFor();
    assert.equal(await refused.review.isVisible(), true);
    assert.equal(await refused.confirm.isVisible(), false);
  }
  assert.equal(refused.state.renewals.length, 1);
  assert.equal(state.items, signed, 'the cart is untouched');
});

test('outside the cart page a country change asks first, and a company buyer is never confirmed', async (t) => {
  const elsewhere = await movedCart(t, { path: '/collections' });
  await elsewhere.visit('DE');
  await elsewhere.repair.getByText('Items not confirmed for this country.').waitFor();
  assert.deepEqual(elsewhere.state.renewals, []);
  await Promise.all([elsewhere.page.waitForURL('**/cart'), elsewhere.confirm.click()]);
  await elsewhere.settled('DE');

  const company = await movedCart(t, { company: true });
  await company.visit('DE');
  await company.repair.getByText('Not available for a company & its buyers; remove them.').waitFor();
  assert.equal(await company.confirm.count(), 0);
  assert.deepEqual(company.state.renewals, []);
});

test('a free decoration, whose price looks right in every country, is confirmed for the new country too', async (t) => {
  const { page, state, repair, visit, settled } = await movedCart(t, { free: true });
  await visit('NL');
  await settled('NL');
  await visit('DE');
  await settled('DE');
  assert.deepEqual(state.renewals, [{ country: 'DE' }]);

  // Right after a country change elsewhere this page still names the old country. The cart is valid, so an outdated
  // page must neither complain nor sign it back.
  await page.evaluate(() => {
    const element = document.querySelector('insignia-cart-repair');
    element?.setAttribute('country', 'NL');
    sessionStorage.removeItem('insignia-cart-move-v1');
  });
  const checked = page.waitForResponse((response) => new URL(response.url()).pathname === '/cart');
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await checked;
  await page.waitForTimeout(300);
  assert.equal(await repair.locator('p').isVisible(), false);
  assert.equal(state.renewals.length, 1);

  // What is wrong in any country is still named on an outdated page: here lines of two signed sets.
  const other = {
    _insignia_line_v3: v3Line({ currency: 'EUR', country: 'DE', set: 9, validThroughDay: utcDay() + 2 }),
  };
  state.items.push({ key: 'other', product_id: 111, variant_id: 101, quantity: 1, properties: other });
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await repair.getByText('Customized items changed & need review.').waitFor();
  state.items.pop();

  // A theme that names no country or Market gives no reason to complain either.
  await page.evaluate(() => {
    const element = document.querySelector('insignia-cart-repair');
    element?.setAttribute('country', '');
    element?.setAttribute('market-id', '');
  });
  const read = page.waitForResponse('**/cart.js');
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await read;
  await page.waitForTimeout(300);
  assert.equal(await repair.locator('p').isVisible(), false);
  assert.equal(state.renewals.length, 1);
});

/** The real limit of a renewal, passed fifteen times faster. */
const fastLimit = (page: Page) =>
  page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => timeout(ms === 15_000 ? 1000 : ms);
  });
/** A tab the browser suspended halfway a renewal: it keeps the lock until it is closed. */
async function suspendedTab(page: Page) {
  const [other] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => void window.open('/'))]);
  await other.evaluate(
    () =>
      new Promise<void>((resolve) => {
        void navigator.locks.request('insignia-cart-renewal', () => {
          resolve();
          return new Promise(() => {});
        });
      }),
  );
  return other;
}
/** A promise the test settles when it wants to. */
function gate() {
  let open = () => {};
  const opened = new Promise<undefined>((resolve) => {
    open = () => resolve(undefined);
  });
  return { open, opened };
}

test('Check out is held for a limited time, whatever keeps the renewal waiting', async (t) => {
  const { page, state, repair, confirm, visit, settled } = await movedCart(t);
  await fastLimit(page);
  const checkout = page.getByRole('button', { name: 'Check out' });
  /** The limit passed: the buyer may check out or confirm the items. */
  const released = async () => {
    await repair.getByText('Items not confirmed for this country.').waitFor();
    assert.equal(await confirm.isVisible(), true);
    assert.equal(await checkout.getAttribute('aria-disabled'), null);
  };

  const other = await suspendedTab(page);
  await visit('DE');
  await repair.getByText('Updating items for this country.').waitFor();
  assert.equal(await checkout.getAttribute('aria-disabled'), 'true');
  await released();
  assert.deepEqual(state.renewals, []);
  // The buyer's own try has the same limit and the same way out.
  await confirm.click();
  await repair.getByText('Updating items for this country.').waitFor();
  await released();
  assert.deepEqual(state.renewals, []);
  await other.close();

  // The server answers after the limit: nothing is written any more behind the buyer's back.
  const untouched = async () => {
    await page.waitForTimeout(300);
    assert.deepEqual(
      state.items.map((item) => item.key),
      ['ordinary', 'signed-NL'],
    );
    assert.equal(await confirm.isVisible(), true);
  };
  const answer = gate();
  state.answer = () => answer.opened;
  await confirm.click();
  await released();
  answer.open();
  await untouched();

  // Nor when the cart was being read for the last time before the first write.
  const reading = gate();
  const signed = state.renewals.length;
  let reads = 0;
  await page.route('**/cart.js', async (route) => {
    if (state.renewals.length > signed && !reads++) await reading.opened;
    return route.fallback();
  });
  await confirm.click();
  await expectEventually(() => reads > 0);
  await released();
  reading.open();
  await untouched();

  // A cart being written keeps Check out held until that ends: leaving now would keep both sets.
  const write = gate();
  await page.route('**/cart/update.js', async (route) => {
    await write.opened;
    return route.fallback();
  });
  await confirm.click();
  await expectEventually(() => state.items.length === 3);
  await page.waitForTimeout(1500);
  assert.equal(await checkout.getAttribute('aria-disabled'), 'true');
  await checkout.click({ force: true });
  assert.equal(state.checkouts, 0);
  write.open();
  await settled('DE');
});

test('Check out is released when the cart write itself fails', async (t) => {
  const { page, state, repair, review, visit } = await movedCart(t);
  await fastLimit(page);
  const write = gate();
  await page.route('**/cart/add.js', async (route) => {
    await write.opened;
    return route.fulfill({ status: 422, json: { status: 422, description: 'Refused' } });
  });
  // The swap in place that follows a refused add is refused too.
  await page.route('**/cart/change.js', (route) => route.fulfill({ status: 422, json: { status: 422 } }));
  await visit('DE');
  await repair.getByText('Updating items for this country.').waitFor();
  const checkout = page.getByRole('button', { name: 'Check out' });
  await page.waitForTimeout(1500);
  assert.equal(await checkout.getAttribute('aria-disabled'), 'true');
  // The theme changes its own button meanwhile; its value stays.
  await checkout.evaluate((button) => button.setAttribute('aria-disabled', 'false'));
  write.open();
  await repair.getByText('Country or currency changed.').waitFor();
  assert.equal(await review.isVisible(), true);
  assert.equal(await checkout.getAttribute('aria-disabled'), 'false');
  assert.deepEqual(
    state.items.map((item) => item.key),
    ['ordinary', 'signed-NL'],
  );
  await checkout.click();
  await page.waitForURL('**/checkout**');
});

test('an expired offer that could not be renewed in time keeps its Renew button', async (t) => {
  const { page, state, repair, visit, settled } = await movedCart(t, { expired: true });
  await fastLimit(page);
  const other = await suspendedTab(page);
  await visit('NL');
  const renew = repair.getByRole('button', { name: 'Renew prices', exact: true });
  await renew.click();
  await expectEventually(() => renew.isDisabled());
  await expectEventually(async () => (await renew.isVisible()) && (await renew.isEnabled()));
  await repair.getByText('Customization prices expired.').waitFor();
  assert.deepEqual(state.renewals, []);
  await other.close();
  await renew.click();
  await settled('NL');
  assert.equal(state.renewals.length, 1);
});

// Playwright's Chromium runs without the back/forward cache (and Vite's WebSocket rules it out), so the event a browser
// sends for a restored page is sent by hand.
test('a cart page the browser restores after a country change in checkout is loaded again and confirmed', async (t) => {
  const { page, state, repair, visit, settled } = await movedCart(t);
  const restore = (persisted: boolean) =>
    page.evaluate((value) => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: value }));
    }, persisted);
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest()) loads++;
  });
  await visit('NL');
  await settled('NL');
  assert.equal(loads, 1);
  // Restored in the same country: the page stays, and only the cart is read again.
  const read = page.waitForResponse('**/cart.js');
  await restore(true);
  await read;
  await page.waitForTimeout(200);
  assert.equal(loads, 1);

  state.country = 'DE';
  await restore(false);
  await page.waitForTimeout(200);
  assert.equal(loads, 1, 'an ordinary page load is no restore');
  await restore(true);
  await expectEventually(() => state.renewals.length === 1);
  await settled('DE');
  // Loaded again for the new country, and once more to show the new lines.
  assert.equal(loads, 3);
  await page.waitForTimeout(300);
  assert.equal(loads, 3);
  assert.deepEqual(state.renewals, [{ country: 'DE' }]);
  assert.equal(await repair.locator('p').isVisible(), false);

  // Restored while a renewal runs: a reload would cut its cart writes off.
  const { open, opened } = gate();
  state.answer = () => opened;
  await page.evaluate(() => sessionStorage.removeItem('insignia-cart-move-v1'));
  await visit('NL');
  await expectEventually(() => state.renewals.length === 2);
  const before = loads;
  state.country = 'DE';
  const compared = page.waitForResponse((response) => new URL(response.url()).pathname === '/cart');
  await restore(true);
  await compared;
  await page.waitForTimeout(200);
  assert.equal(loads, before);
  state.country = 'NL';
  open();
  await settled('NL');
});

async function expectEventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(await check());
}

for (const [locale, expected] of [
  ['en.default', "Customization isn't available for your country or currency."],
  ['fr', 'La personnalisation n’est pas disponible pour votre pays ou votre devise.'],
] as const) {
  test(`cart repair shows ${locale} translations once escaped, with literal apostrophes (D2)`, async (t) => {
    const html = await renderTheme(t, null, false, { locale });
    const page = await browserFixture(t);
    await page.route('**/cart.js', (route) =>
      route.fulfill({
        json: {
          currency: 'EUR',
          items: [
            {
              product_id: 111,
              quantity: 1,
              original_price: 920,
              properties: {
                _insignia_line_v3: v3Line({
                  currency: 'EUR',
                  country: 'NL',
                  marketId: '7',
                  validThroughDay: utcDay() + 2,
                }),
              },
            },
          ],
        },
      }),
    );
    await page.route('**/apps/insignia/v1/**', (route) =>
      route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } }),
    );
    await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
    const repair = page.locator('insignia-cart-repair');
    const notice = repair.getByText(expected);
    await notice.waitFor();
    assert.match(await notice.innerText(), /['’]/);
    assert.doesNotMatch(await repair.innerText(), /&#39;|&amp;|&quot;/);
  });
}

const companyCustomer = { 'b2b?': true, name: 'Ada Buyer', current_company: { name: 'Acme Workwear' } };

test('the theme only says that a customer buys for a company, never who or which (B2B)', async (t) => {
  const guest = await renderTheme(t, 'required', true);
  const shopper = await renderTheme(t, 'required', true, {
    customer: { 'b2b?': false, name: 'Ada Buyer', current_company: null },
  });
  assert.doesNotMatch(guest, /company-buyer/);
  assert.equal(shopper, guest, 'an ordinary customer gets the same page as a guest');
  const company = await renderTheme(t, 'required', true, { customer: companyCustomer });
  assert.equal(company.match(/company-buyer="true"/g)?.length, 3, 'manual block, automatic placement and cart review');
  assert.equal(
    company.replace(/\s*company-buyer="true"/g, '').replace(/\s+/g, ' '),
    guest.replace(/\s+/g, ' '),
    'nothing else differs',
  );
  // Sold out would be the wrong reason: the product can't be customized for a company in stock either.
  assert.doesNotMatch(
    await renderTheme(t, 'required', true, { customer: companyCustomer, available: false }),
    /sold-out|aria-disabled/,
  );
});

test('Customise tells a company buyer why it is not available, before any request (B2B)', async (t) => {
  for (const manual of [false, true]) {
    const html = await renderTheme(t, 'required', manual, { customer: companyCustomer });
    const page = await browserFixture(t);
    const requests: string[] = [];
    page.on('request', (request) => {
      if (/\/apps\/insignia\/|\/cart\//.test(request.url())) requests.push(request.url());
    });
    await page.evaluate(
      (markup) =>
        document.body.insertAdjacentHTML(
          'beforeend',
          `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button type="submit" name="add" class="button">Buy</button></form></product-form-component>${markup}</section>`,
        ),
      html,
    );
    const trigger = page.getByRole('button', { name: 'Customise & draw', exact: true });
    await trigger.hover();
    // Twice: closing the explanation leaves Customise working.
    for (let opening = 0; opening < 2; opening++) {
      await trigger.click();
      const dialog = page.locator('dialog[open]');
      await dialog
        .getByText("Customization isn't available when you buy for a company. We didn't change your cart.", {
          exact: true,
        })
        .waitFor();
      assert.equal(await dialog.getByRole('button').count(), 1, 'only Close');
      assert.equal(await page.locator('iframe').count(), 0);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }
    assert.deepEqual(requests, [], manual ? 'manual block' : 'automatic placement');
    assert.equal(await page.locator('button[name=add]').isVisible(), false, 'required customization still applies');
  }
});

test('the cart tells a company buyer why customized items cannot be bought and removes them (B2B)', async (t) => {
  const html = await renderTheme(t, null, false, { customer: companyCustomer });
  const page = await browserFixture(t, [selectedFrameAssets()]);
  // Added before logging in. Its price happens to match, or has expired: neither may hide the reason or offer Renew.
  const customized = (validThroughDay: number) => ({
    key: 'custom',
    product_id: 111,
    variant_id: 101,
    quantity: 1,
    original_price: 1745,
    properties: { _insignia_line_v3: v3Line({ validThroughDay }) },
  });
  const plain = { key: 'plain', product_id: 9, variant_id: 9, quantity: 1, original_price: 500, properties: {} };
  let items: Record<string, unknown>[] = [plain, customized(utcDay() + 2)];
  const appRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/apps/insignia/')) appRequests.push(request.url());
  });
  await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', items, attributes: {} } }));
  await page.route('**/cart/update.js', (route) => {
    const { updates = {} } = route.request().postDataJSON() as { updates?: Record<string, number> };
    items = items.filter((item) => updates[String(item.key)] !== 0);
    return route.fulfill({ json: { currency: 'USD', items, attributes: {} } });
  });
  await page.route('**/cart', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Cart</title>' }),
  );
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  const reason = repair.getByText('Not available for a company & its buyers; remove them.');
  await reason.waitFor();
  items = [plain, customized(utcDay() - 3)];
  const reread = page.waitForResponse((response) => response.url().endsWith('/cart.js'));
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await reread;
  await reason.waitFor();
  assert.equal(await repair.getByRole('button', { name: 'Renew prices' }).count(), 0);
  // Editing is refused too, so the entry never promises it.
  assert.equal(await repair.getByRole('button', { name: 'Edit customized items' }).count(), 0);
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).click();
  const ui = page.frameLocator('dialog[open] iframe');
  await ui
    .getByText("Customization isn't available when you buy for a company. We didn't change your cart.", { exact: true })
    .waitFor();
  await ui.getByRole('button', { name: 'Review removing all customized items', exact: true }).click();
  await Promise.all([
    page.waitForURL('**/cart'),
    ui.getByRole('button', { name: 'Confirm cart update', exact: true }).click(),
  ]);
  assert.deepEqual(items, [plain], 'the ordinary line stays');
  assert.deepEqual(appRequests, [], 'no configuration, session or signing');
});

test('the manual Customise block falls back to its translated label, escaped once (D2)', async (t) => {
  const html = await renderTheme(t, 'required', true, { buttonLabel: '' });
  const page = await browserFixture(t);
  await page.evaluate(
    (markup) =>
      document.body.insertAdjacentHTML(
        'beforeend',
        `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button type="submit" name="add">Buy</button></form></product-form-component>${markup}</section>`,
      ),
    html,
  );
  assert.equal(await page.locator('insignia-buyer').getAttribute('trigger-label'), "Customise it's");
});

test('a product Shopify reports sold out keeps Customise visible but disabled with its translated reason (#793)', async (t) => {
  for (const manual of [false, true]) {
    const html = await renderTheme(t, 'required', manual, { locale: 'fr', available: false });
    const page = await browserFixture(t);
    const configReads: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/apps/insignia/v1/config')) configReads.push(request.url());
    });
    await page.evaluate(
      (markup) =>
        document.body.insertAdjacentHTML(
          'beforeend',
          `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="102"><button type="submit" name="add" class="button">Buy</button></form></product-form-component>${markup}</section>`,
        ),
      html,
    );
    const owner = manual ? 'insignia-buyer:not([data-insignia-auto])' : 'insignia-buyer[data-insignia-auto]';
    assert.equal(await page.locator('insignia-theme-integration').getAttribute('sold-out'), 'Épuisé');
    await page.locator(owner).waitFor({ state: 'attached' });
    assert.equal(await page.locator(owner).getAttribute('sold-out'), 'Épuisé');
    const trigger = page.getByRole('button', { name: 'Customise & draw', exact: true });
    await trigger.waitFor();
    assert.equal(await trigger.getAttribute('aria-disabled'), 'true', manual ? 'manual block' : 'automatic placement');
    assert.equal(
      await trigger.evaluate((button) =>
        (button.getAttribute('aria-describedby') ?? '')
          .split(' ')
          .map((id) => document.getElementById(id)?.textContent)
          .join(' '),
      ),
      'Épuisé',
    );
    assert.equal(await page.getByText('Épuisé', { exact: true }).isVisible(), true);
    // Still focusable, so a keyboard or screen-reader user meets the reason; activation opens nothing.
    await trigger.focus();
    assert.equal(await trigger.evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press('Enter');
    // Playwright refuses to click an aria-disabled control; force the pointer activation a buyer can still make.
    await trigger.click({ force: true });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('iframe, dialog[open]').count(), 0);
    // Only the context check, which this storefront does not refuse; activation prepares nothing.
    assert.deepEqual(
      configReads.map((url) => new URL(url).search),
      ['?productId=111&country=US&marketId=42'],
    );
    // The purchase controls stay replaced: the native button would only offer the same sold-out state.
    assert.equal(await page.locator('button[name=add]').isVisible(), false);
  }
});

test('the manual block server-renders its sold-out reason and the upgrade reuses it (#653, #793)', async (t) => {
  const html = await renderTheme(t, 'required', true, { available: false });
  const page = await browserFixture(t);
  // An inert parse never upgrades custom elements, so this is the markup a buyer sees before the script runs.
  const before = await page.evaluate((markup) => {
    const buyer = new DOMParser().parseFromString(markup, 'text/html').querySelector('insignia-buyer');
    const trigger = buyer?.querySelector('button[slot="trigger"]');
    const reason = buyer?.querySelector(':scope > [slot="availability"]');
    return {
      disabled: trigger?.getAttribute('aria-disabled'),
      describedby: trigger?.getAttribute('aria-describedby'),
      reasonId: reason?.id,
      reasonText: reason?.textContent,
      reasonStyle: reason?.getAttribute('style'),
    };
  }, html);
  assert.deepEqual(before, {
    disabled: 'true',
    describedby: 'insignia-availability-111',
    reasonId: 'insignia-availability-111',
    reasonText: 'Sold out & gone',
    reasonStyle: 'display:block;margin-block-start:.5em',
  });
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', `<section>${markup}</section>`), html);
  const buyer = page.locator('insignia-buyer:not([data-insignia-auto])');
  await buyer.waitFor({ state: 'attached' });
  const trigger = buyer.locator('button[slot="trigger"]');
  assert.equal(await trigger.getAttribute('aria-disabled'), 'true');
  assert.equal(await buyer.locator(':scope > [slot="availability"]').count(), 1, 'The upgrade adds no second reason');
  assert.equal(await trigger.getAttribute('aria-describedby'), 'insignia-availability-111');
  // The reason still leaves with the sold-out state.
  await buyer.evaluate((element) => element.removeAttribute('sold-out'));
  assert.equal(await buyer.locator(':scope > [slot="availability"]').count(), 0);
  assert.equal(await trigger.getAttribute('aria-disabled'), null);
  assert.equal(await trigger.getAttribute('aria-describedby'), null);
});

test('the manual block drops its server-rendered Sold out when the shop refuses the Market (5.1.2)', async (t) => {
  const html = await renderTheme(t, 'required', true, { available: false });
  const page = await browserFixture(t);
  await page.route('**/apps/insignia/v1/config?*', (route) =>
    route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } }),
  );
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', `<section>${markup}</section>`), html);
  const buyer = page.locator('insignia-buyer:not([data-insignia-auto])');
  await buyer.waitFor({ state: 'attached' });
  await buyer.locator(':scope > [slot="availability"]').waitFor({ state: 'detached' });
  const trigger = buyer.locator('button[slot="trigger"]');
  assert.equal(await trigger.getAttribute('aria-disabled'), null);
  assert.equal(await trigger.getAttribute('aria-describedby'), null);
});

test('a Customise for repairing a cart line ignores sold-out', async (t) => {
  const page = await browserFixture(t);
  await page.evaluate(() =>
    document.body.insertAdjacentHTML(
      'beforeend',
      '<insignia-buyer repair sold-out="Sold out" product-id="111"><button slot="trigger">Review</button></insignia-buyer>',
    ),
  );
  const trigger = page.locator('insignia-buyer[repair] button[slot="trigger"]');
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('aria-disabled'), null);
  assert.equal(await trigger.getAttribute('aria-describedby'), null);
  assert.equal(await page.locator('insignia-buyer [slot="availability"]').count(), 0);
});

test('a product with any variant for sale, including one that continues selling, keeps Customise enabled', async (t) => {
  // Shopify reports product.available true when a variant has stock, is untracked or continues selling when out of
  // stock; only its sold-out variants are hinted, and the Designer warns about those (#637).
  const html = await renderTheme(t, 'required', true, { available: true });
  assert.equal(html.includes('sold-out='), false);
  // The reason is a translation: Shopify's `t` escapes it once.
  assert.match(await renderTheme(t, 'required', true, { available: false }), /sold-out="Sold out &amp; gone"/);
  const page = await browserFixture(t);
  await page.evaluate(
    (markup) =>
      document.body.insertAdjacentHTML(
        'beforeend',
        `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="102"><button type="submit" name="add">Buy</button></form></product-form-component>${markup}</section>`,
      ),
    html,
  );
  const trigger = page.getByRole('button', { name: 'Customise & draw', exact: true });
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('aria-disabled'), null);
  assert.equal(await trigger.getAttribute('aria-describedby'), null);
  assert.equal(await page.locator('insignia-buyer').getAttribute('unavailable-variant-ids'), '102');
});
