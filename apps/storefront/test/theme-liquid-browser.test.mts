import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Liquid } from 'liquidjs';
import { chromium, type Locator, type Page } from 'playwright';
import type { Plugin } from 'vite';
import type { BuyerConfig } from '../src/buyer.ts';
import { shirtConfig } from './buyer-configs.mts';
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
    customer?: { name: string; current_company: { name: string } | null; current_location: { id: number } | null };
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
        'insignia.unavailable': "Isn't available",
        'insignia.cart_review.label': 'Review customized items',
        'insignia.cart_review.edit_label': 'Edit customized items',
        'insignia.cart_review.message': 'Customized items changed & need review.',
        'insignia.cart_review.renew_label': 'Renew prices',
        'insignia.cart_review.expired_message': 'Customization prices expired.',
        'insignia.cart_review.context_message': 'Country or currency changed.',
        'insignia.cart_review.unsupported_message': 'Not available for this country & currency; switch back.',
        'insignia.cart_review.renew_failed_message': 'Prices could not be renewed.',
        'insignia.cart_review.gone_message': 'One item can’t be ordered & must go.',
        'insignia.cart_review.gone_message_many': '[count] items can’t be ordered & must go.',
        'insignia.cart_review.remove_label': 'Remove it',
        'insignia.cart_review.remove_label_many': 'Remove them',
        'insignia.cart_review.remove_failed_message': 'Cart not updated.',
        'insignia.cart_review.removed_message': '1 item left & can’t be ordered.',
        'insignia.cart_review.removed_message_many': '[count] items left & can’t be ordered.',
        'insignia.cart_review.removed_message_named': '[product] left & can’t be ordered.',
        'insignia.cart_review.line_label': 'Customized',
        'insignia.cart_review.line_review_label': 'Customized · needs review',
        'insignia.cart_review.line_gone_label': 'Can’t be ordered anymore',
        'insignia.cart_review.line_edit_label': 'Edit customization',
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
  assert.equal(await page.locator('insignia-buyer[data-insignia-auto]').getAttribute('variant-ids'), '101,102,103');
  assert.equal(await integration.getAttribute('trigger-label'), 'Customise & draw');
  assert.equal(await page.locator('insignia-buyer[data-insignia-auto]').getAttribute('line-label'), 'Customized');
  assert.equal(
    await page.locator('insignia-buyer[data-insignia-auto]').getAttribute('unavailable-label'),
    "Isn't available",
  );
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
    await page.locator('insignia-buyer:not([data-insignia-auto])').getAttribute('unavailable-label'),
    "Isn't available",
  );
  assert.equal(
    await page.locator('insignia-buyer:not([data-insignia-auto])').getAttribute('unavailable-variant-ids'),
    '102',
  );
  assert.equal(
    await page.locator('insignia-buyer:not([data-insignia-auto])').getAttribute('variant-ids'),
    '101,102,103',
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
        .getByText('Not available for your country or currency.', {
          exact: true,
        })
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
  signsBase?: boolean;
  companyLocationId?: string;
}) {
  return (
    lineCarriers([{ variantId: '101', unitMinor: '1745' }], {
      currency: context.currency ?? 'USD',
      country: context.country ?? 'US',
      marketId: context.marketId ?? '42',
      validThroughDay: context.validThroughDay,
      set: context.set ?? 1,
      signsBase: context.signsBase,
      companyLocationId: context.companyLocationId,
    }).carriers[0] ?? ''
  );
}
const utcDay = () => Math.floor(Date.now() / 86400000);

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
  // The cart page of a theme whose rows aren't recognized.
  await page.evaluate((markup) => {
    history.replaceState(null, '', '/cart');
    document.body.insertAdjacentHTML('beforeend', markup);
  }, html);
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

test('on a product page the review entry opens that product, not the newest line in the cart', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const signed = (product_id: number) => ({ ...reviewLine(product_id), original_price: 1745 });
  let items = [reviewLine(222), reviewLine(111)];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items } }));
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).waitFor();
  assert.deepEqual(await reviewedProducts(repair), ['111']);
  // A line that needs review still comes first, whatever the page.
  items = [reviewLine(222), signed(111)];
  await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }));
  await repair.locator('insignia-buyer[product-id="222"]').waitFor({ state: 'attached' });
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
  // Any screen opened from the review entry will do; the one for an unsupported context needs no session.
  await page.route('**/apps/insignia/v1/**', (route) =>
    route.fulfill({ status: 422, json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' } }),
  );
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).click();
  const close = page.locator('dialog[open]').getByRole('button', { name: 'Close', exact: true });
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

/** What the browser sends when it shows a page again as it was left; `loads` counts the page loads that follow. */
async function restoredPage(page: Page) {
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads++;
  });
  return async (persisted = true) => {
    await page.evaluate((value) => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: value }));
    }, persisted);
    await page.waitForTimeout(200);
    return loads;
  };
}

test('a page that Back restores is loaded again only when its customized items need review', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const signed = { ...reviewLine(111), original_price: 1745 };
  let items = [signed];
  let failing = false;
  let reads = 0;
  await page.route('**/cart.js', (route) => {
    reads++;
    return failing ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { items } });
  });
  await page.evaluate((markup) => {
    history.replaceState(null, '', '/cart');
    document.body.insertAdjacentHTML('beforeend', markup);
  }, html);
  await page.getByRole('button', { name: 'Edit customized items', exact: true }).waitFor();
  const restore = await restoredPage(page);
  reads = 0;
  assert.equal(await restore(), 0, 'the signed prices still hold: the page stays');
  assert.equal(reads, 1);
  // In checkout the buyer chose a country with another garment price.
  items = [reviewLine(111)];
  assert.equal(await restore(false), 0, 'an ordinary page load is no restore');
  assert.equal(reads, 1);
  failing = true;
  assert.equal(await restore(), 0, 'without an answer the page stays');
  failing = false;
  assert.equal(await restore(), 1);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('insignia-cart-repair').count(), 0, 'this is the page loaded again');
});

test('a restored page keeps an open review Designer', async (t) => {
  const { page, close } = await openReviewDesigner(t);
  const restore = await restoredPage(page);
  assert.equal(await restore(), 0);
  assert.equal(await close.isVisible(), true);
  await close.click();
  await close.waitFor({ state: 'hidden' });
  assert.equal(await restore(), 1);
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
  assert.equal(reads, 2, 'the second read asks what can be done about its items');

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

  // Its own link is the way in, so there is no button.
  const edit = page.getByRole('button', { name: 'Edit customization: Tee', exact: true });
  await edit.waitFor();
  assert.equal(await edit.count(), 1);
  const trigger = page.getByRole('button', { name: /^(Edit|Review) customized items$/ });
  assert.equal(await trigger.count(), 0);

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

  // The review entry sits right above the checkout group, before checkout and the footer in reading/tab order.
  await trigger.waitFor();
  assert.equal(await trigger.textContent(), 'Review customized items');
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

  // It stays reachable in a theme that keeps the checkout column in a stacking context of its own and
  // draws a later section (Horizon: "You may also like") over the bottom of the window.
  await page.locator('.insignia-cart-review[data-needs-review]').waitFor();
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

/** One cart row of a variant, with what the cart saved for it; `saved` is left out of an older cart line. */
type SavedRow = { title: string; saved?: unknown; variant?: number; lost?: boolean; plain?: boolean };
/**
 * A cart page and a cart drawer as Dawn and Horizon write them: rows in cart order, an image link without text and a
 * title link per row, and no `_` properties. The theme draws its own rows; a test decides when it does and when
 * `cart.js` answers.
 */
async function savedLabelCart(t: TestContext, options: { locale?: 'en.default' | 'fr'; rows: SavedRow[] }) {
  const html = await renderTheme(t, null, false, { locale: options.locale });
  const page = await browserFixture(t);
  let rows = options.rows;
  let held: Promise<void> | undefined;
  await page.route('**/cart.js', async (route) => {
    const items = rows.map(({ saved, variant = 101, lost, plain }) => ({
      product_id: 111,
      variant_id: variant,
      quantity: 1,
      original_price: lost ? 995 : 1745,
      properties: plain
        ? {}
        : {
            _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2 }),
            ...(saved === undefined ? {} : { _customized_label: saved }),
          },
    }));
    await held;
    await route.fulfill({ json: { items, currency: 'USD' } }).catch(() => {});
  });
  await page.route('**/cart/change.js', (route) => route.fulfill({ json: {} }));
  await page.evaluate((markup) => {
    history.replaceState(null, '', '/cart');
    document.body.insertAdjacentHTML(
      'beforeend',
      `<cart-drawer><cart-drawer-items><form action="/cart"></form></cart-drawer-items></cart-drawer>
      <cart-items><form action="/cart"></form></cart-items>${markup}`,
    );
  }, html);
  const draw = (shown: SavedRow[]) =>
    page.evaluate(
      (list) => {
        for (const form of document.querySelectorAll('cart-drawer-items form, cart-items form'))
          form.innerHTML = `<table>${list
            .map(
              ({ title, variant }) =>
                `<tr><td><a href="/products/x?variant=${variant}" aria-hidden="true"> </a></td>` +
                `<td><a href="/products/x?variant=${variant}">${title}</a><dl><dd>Size: M</dd></dl></td></tr>`,
            )
            .join('')}</table>`;
      },
      shown.map(({ title, variant = 101 }) => ({ title, variant })),
    );
  /** What each row says in the page; the drawer must say the same. */
  const texts = async () => {
    const read = (scope: string) =>
      page
        .locator(`${scope} tr`)
        .evaluateAll((found) =>
          found.map((row) =>
            [...row.querySelectorAll('.insignia-cart-line-marker')].map((marker) => marker.textContent).join('|'),
          ),
        );
    const [inPage, inDrawer] = [await read('cart-items'), await read('cart-drawer')];
    assert.deepEqual(inDrawer, inPage);
    return inPage;
  };
  const until = async (expected: string[]) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && JSON.stringify(await texts().catch(() => [])) !== JSON.stringify(expected))
      await page.waitForTimeout(20);
    assert.deepEqual(await texts(), expected);
  };
  return {
    page,
    draw,
    texts,
    until,
    /** The cart changes in the shop, and the theme's own request for it is done. */
    change: async (next: SavedRow[]) => {
      rows = next;
      await page.evaluate(() => fetch('/cart/change.js', { method: 'POST', body: '{}' }).then((r) => r.text()));
    },
    /** The cart changes on another page. */
    later: async (next: SavedRow[]) => {
      rows = next;
    },
    /** Holds back every `cart.js` answer until the returned function is called. */
    hold: () => {
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}
const front = { title: 'Tee', saved: 'Customized: Front' };
const back = { title: 'Tee', saved: 'Customized: Back' };

test('the cart says where each design is, in the page and the drawer, also after a change, a removal and a re-render', async (t) => {
  const cart = await savedLabelCart(t, { rows: [front, back] });
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  assert.equal(
    await cart.page
      .locator('cart-items tr')
      .first()
      .evaluate((row) => row.querySelector('a:not([aria-hidden])')?.nextElementSibling?.textContent),
    'Customized: Front',
    'a screen reader reads it right after the product name',
  );
  // The theme draws the same rows again, without another cart change.
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  // A changed quantity keeps the lines.
  await cart.change([front, back]);
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  await cart.change([back]);
  await cart.draw([back]);
  await cart.until(['Customized: Back']);
});

test('while the cart and the rows can differ, no row names a position', async (t) => {
  const cart = await savedLabelCart(t, { rows: [front, back] });
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  // The theme is first: the rows changed order while the cart is still being read.
  let release = cart.hold();
  await cart.change([back, front]);
  await cart.draw([back, front]);
  await cart.until(['Customized', 'Customized']);
  release();
  await cart.until(['Customized: Back', 'Customized: Front']);
  // The theme is first with a removal.
  release = cart.hold();
  await cart.change([front]);
  await cart.draw([front]);
  await cart.until(['Customized']);
  release();
  await cart.until(['Customized: Front']);
  // Insignia is first: the row that is going away must not take the name of the one that stays.
  await cart.change([front, back]);
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  await cart.change([back]);
  await cart.until(['Customized', 'Customized']);
  await cart.draw([back]);
  await cart.until(['Customized: Back']);
  // A cart that can't be read names nothing either.
  await cart.page.route('**/cart.js', (route) => route.fulfill({ status: 500, body: '' }));
  await cart.change([front]);
  await cart.draw([front]);
  await cart.until(['Customized']);
});

test('rows the theme leaves alone keep their text during a cart change', async (t) => {
  const cart = await savedLabelCart(t, { rows: [front, back] });
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  await cart.page.evaluate(() => {
    const seen: (string | null)[] = [];
    Object.assign(window, { seen });
    new MutationObserver((records) => {
      for (const { addedNodes } of records) for (const node of addedNodes) seen.push(node.textContent);
    }).observe(document.querySelector('cart-items') ?? document.body, { childList: true, subtree: true });
  });
  // Adding the labels queues one more pass on the next frame. Under load it could still wait here, and run during the
  // change, when no position is certain.
  await cart.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const release = cart.hold();
  const asked = cart.page.waitForRequest('**/cart.js');
  await cart.change([front, back]);
  await asked;
  await cart.until(['Customized: Front', 'Customized: Back']);
  release();
  await cart.page.waitForTimeout(200);
  assert.deepEqual(await cart.page.evaluate(() => (window as unknown as { seen: string[] }).seen), []);
});

test('Back to a kept page names a position only when the cart still says the same', async (t) => {
  const cart = await savedLabelCart(t, { rows: [front, back] });
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  const comeBack = async (next: SavedRow[]) => {
    const read = cart.page.waitForResponse('**/cart.js');
    await cart.later(next);
    await cart.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await read;
    await cart.page.waitForTimeout(100);
  };
  await comeBack([front, back]);
  await cart.until(['Customized: Front', 'Customized: Back']);
  // Another page changed the cart, and these rows are old.
  await comeBack([{ title: 'Tee', saved: 'Customized: Left' }, front]);
  await cart.until(['Customized', 'Customized']);
});

test('a row that cannot be matched, needs review or has no usable text does not name a position', async (t) => {
  const cart = await savedLabelCart(t, { rows: [front, back] });
  // Fewer rows than lines: only a text that all of them share is certain.
  await cart.draw([front]);
  await cart.until(['Customized']);
  await cart.change([front, front]);
  await cart.until(['Customized: Front']);
  await cart.change([front, { title: 'Tee' }]);
  await cart.until(['Customized']);
  // The same variant without a design is not marked, and the others keep their own text.
  const plain = { title: 'Tee', plain: true };
  await cart.change([front, plain, back]);
  await cart.draw([front, plain, back]);
  await cart.until(['Customized: Front', '', 'Customized: Back']);
  // Review wins over the saved text.
  await cart.change([front, { ...back, lost: true }]);
  await cart.draw([front, back]);
  await cart.until(['Customized: Front', 'Customized · needs review']);
  // Anyone can change the text: it is shown as text or not at all.
  const html = { title: 'Tee', saved: 'Customized: <img src=x onerror="window.hacked=1">' };
  const odd: SavedRow[] = [
    html,
    ...['x'.repeat(5000), 'Front', 'Customized: a\nb', 7].map((saved) => ({ title: 'Tee', saved })),
  ];
  await cart.change(odd);
  await cart.draw(odd);
  await cart.until([html.saved, 'Customized', 'Customized', 'Customized', 'Customized']);
  assert.equal(await cart.page.locator('.insignia-cart-line-marker *').count(), 0);
  assert.equal(await cart.page.evaluate(() => 'hacked' in window), false);
});

test('1 to 32 customized lines each show their own text, and a long one wraps on a small phone', async (t) => {
  const cart = await savedLabelCart(t, { rows: [] });
  await cart.page.setViewportSize({ width: 320, height: 640 });
  for (const count of [1, 5, 24, 25, 32]) {
    const rows = Array.from({ length: count }, (_, index) => ({
      title: 'Tee',
      saved: `Customized: Position ${index + 1}`,
      variant: 101 + (index % 3),
    }));
    await cart.change(rows);
    await cart.draw(rows);
    await cart.until(rows.map(({ saved }) => saved));
  }
  const long = { title: 'Tee', saved: `Customized: ${'W'.repeat(108)}` };
  await cart.change([long]);
  await cart.draw([long]);
  await cart.until([long.saved]);
  assert.ok(await cart.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out');
});

test('the text stays in the language it was saved in; the words without a text follow the page', async (t) => {
  const languages = [
    'Customized',
    'Gepersonaliseerd',
    'Personalisiert',
    'Personnalisé',
    'Personalizado',
    'Personalizzato',
  ];
  const rows: SavedRow[] = [...languages.map((word) => ({ title: 'Tee', saved: `${word}: Front` })), { title: 'Tee' }];
  const cart = await savedLabelCart(t, { locale: 'fr', rows });
  await cart.draw(rows);
  await cart.until([...languages.map((word) => `${word}: Front`), 'Personnalisé']);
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

test('cart repair says plainly when the current country or Market is not supported, without advice to remove', async (t) => {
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
  await repair.getByText('Not available for this country & currency; switch back.').waitFor();
  assert.equal(await repair.getByText('Country or currency changed.').count(), 0);
  assert.equal(await repair.getByRole('button').count(), 0);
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
  await repair.getByText('Not available for this country & currency; switch back.').waitFor();
  assert.equal(await repair.getByText('Country or currency changed.').count(), 0);
  for (let index = 0; index < 3; index++) {
    await refresh();
    assert.equal(await repair.getByText('Not available for this country & currency; switch back.').count(), 1);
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
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await refresh();
  await repair.getByText('Country or currency changed.').waitFor({ state: 'hidden' });
  assert.equal(configReads, 1);

  // A set signed for one country is refused elsewhere at any price; one with signed base prices is not.
  const [line] = cart.items;
  assert.ok(line);
  const elsewhere = (signsBase: boolean) => ({
    ...line,
    properties: { _insignia_line_v3: v3Line({ country: 'CA', validThroughDay: utcDay() + 2, signsBase }) },
  });
  cart = { ...cart, items: [elsewhere(false)] };
  await refresh();
  await repair.getByText('Country or currency changed.').waitFor();
  cart = { ...cart, items: [elsewhere(true)] };
  await refresh();
  await repair.getByText('Country or currency changed.').waitFor({ state: 'hidden' });
  assert.equal(await repair.getByRole('button').count(), 0);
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
        // By now the buyer shops from another country: the renewal is for that one.
        properties: { _insignia_line_v3: v3Line({ country: 'CA', validThroughDay: utcDay() - 3, signsBase: true }) },
      },
    ];
    const attributes: Record<string, string> = {};
    const renewals: { country?: string; marketId?: string }[] = [];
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
    await page.route(/\/apps\/insignia\/v1\/cart-state(\?|$)/, (route) =>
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
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(`**/apps/insignia/v1/quotes/${quoteId}/renew`, async (route) => {
      renewals.push(route.request().postDataJSON());
      if (outcome === 'renew-refused') await answered;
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
    // Without a stored session nobody can renew it: it can't be ordered anymore, which only the cart page says (#1301).
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.insignia-cart-review').count(), 0);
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
    const checked = page.waitForRequest(/\/apps\/insignia\/v1\/cart-state(\?|$)/);
    await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
    if (outcome === 'not-renewable' || outcome === 'other-session') {
      // A session that cannot renew these lines is not offered Renew: only the Designer review remains.
      await checked;
      await repair.getByText('Country or currency changed.').waitFor();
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
      assert.deepEqual(
        renewals.map(({ country, marketId }) => [country, marketId]),
        [['US', '42']],
      );
      assert.deepEqual(
        items.map((item) => [item.key, item.quantity]),
        [
          ['ordinary', 1],
          ['renewed', 3],
        ],
      );
    } else {
      const restore = await restoredPage(page);
      await renew.click();
      await expectEventually(() => renewals.length === 1);
      assert.equal(await restore(), 0, 'loading the page again would cut the renewal off');
      answer();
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

/** A shop whose cart holds one expired customized item (split by a discount when asked) next to an ordinary one. */
async function expiredCart(t: TestContext, { split = false, session = true, active = false } = {}) {
  const html = await renderTheme(t, null);
  const first = await browserFixture(t);
  const origin = new URL(first.url()).origin;
  const context = await required(first.context().browser()).newContext();
  const page = await context.newPage();
  const old = v3Line({ validThroughDay: utcDay() - 3, signsBase: true });
  const custom = (key: string, quantity: number) => ({
    key,
    product_id: 111,
    variant_id: 101,
    quantity,
    original_price: 995,
    properties: { _insignia_line_v3: old } as Record<string, string>,
  });
  const shop = {
    items: [
      { ...custom('ordinary', 1), product_id: 9, variant_id: 9, properties: {} },
      ...(split ? [custom('custom', 1), custom('custom-free', 2)] : [custom('custom', 3)]),
    ],
    renewals: 0,
    writes: 0,
    loads: 0,
    /** Answers the renewal instead of the shop, or holds it up. */
    renew: undefined as (() => Promise<{ status: number; json: unknown } | 'offline' | undefined>) | undefined,
    add: undefined as (() => Promise<number | undefined>) | undefined,
  };
  const quoteId = '11111111-1111-4111-8111-111111111111';
  const applicationId = '22222222-2222-4222-8222-222222222222';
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
    variants: [{ variantId: '101', quantity: 3 }],
  };
  const cart = () => ({ currency: 'USD', items: shop.items, attributes: {} });
  const shell = await (await fetch(origin)).text();
  for (const path of ['cart', 'products/shirt'])
    await context.route(`${origin}/${path}`, (route) => {
      shop.loads++;
      const rows = shop.items
        .map(
          ({ key, variant_id }) =>
            `<div class="cart-item"><a href="/products/shirt?variant=${variant_id}">${key}</a></div>`,
        )
        .join('');
      return route.fulfill({
        contentType: 'text/html',
        body: shell.replace(
          '</main>',
          `</main><cart-items>${rows}</cart-items><div><button type="button" name="checkout">Check out</button></div>${html}`,
        ),
      });
    });
  await context.route('**/cart.js', (route) => route.fulfill({ json: cart() }));
  await context.route('**/cart/update.js', (route) => {
    shop.writes++;
    const { updates } = route.request().postDataJSON() as { updates?: Record<string, number> };
    shop.items = shop.items.filter((item) => updates?.[item.key] !== 0);
    return route.fulfill({ json: cart() });
  });
  await context.route('**/cart/add.js', async (route) => {
    shop.writes++;
    const status = await shop.add?.();
    if (status) return route.fulfill({ status, json: { status, message: 'Cart Error', description: 'No' } });
    const { items } = route.request().postDataJSON() as {
      items: { id: string; quantity: number; properties: Record<string, string> }[];
    };
    for (const { id, quantity, properties } of items)
      shop.items.push({ ...custom('renewed', quantity), variant_id: Number(id), original_price: 1745, properties });
    return route.fulfill({ json: { items } });
  });
  await context.route(/\/apps\/insignia\/v1\/cart-state(\?|$)/, (route) => {
    const expired = shop.items.some(({ properties }) => properties._insignia_line_v3 === old);
    return route.fulfill({ json: { groups: [group], quoteId, repairRequired: expired, renewable: expired } });
  });
  await context.route(`**/apps/insignia/v1/quotes/${quoteId}/renew`, async (route) => {
    shop.renewals++;
    const answer = await shop.renew?.();
    if (answer === 'offline') return route.abort();
    if (answer) return route.fulfill(answer);
    return route.fulfill({
      json: {
        quoteId,
        setId: '33333333-3333-4333-8333-333333333333',
        validThroughDay: utcDay() + 2,
        applicationId,
        buckets: [
          {
            variantId: '101',
            quantity: 3,
            properties: { _insignia_line_v3: v3Line({ set: 2, validThroughDay: utcDay() + 2, signsBase: true }) },
          },
        ],
        desired: [group],
      },
    });
  });
  await context.route('**/apps/insignia/v1/cart-applications/*/confirm', (route) =>
    route.fulfill({ json: { id: applicationId, status: 'APPLIED' } }),
  );
  await context.addInitScript(
    ({ stored, isActive }) => {
      // Playwright's own reads of the page count as a buyer's action.
      Object.defineProperty(navigator, 'userActivation', { value: { isActive } });
      if (stored)
        localStorage.setItem(
          'insignia-buyer-session:/apps/insignia',
          JSON.stringify({
            capability: 'abc.def',
            sessionId: 's',
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          }),
        );
      // Anything that asks for a review, however short, in this tab.
      new MutationObserver(() => {
        const row = [...document.querySelectorAll('.insignia-cart-line-marker')].find((marker) =>
          /needs review/.test(marker.textContent ?? ''),
        );
        const text =
          document.querySelector('.insignia-cart-review[data-needs-review]')?.textContent ?? row?.textContent;
        if (text) sessionStorage.setItem('seen', text);
      }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    },
    { stored: session, isActive: active },
  );
  const seen = (tab = page) => tab.evaluate(() => sessionStorage.getItem('seen'));
  const keys = () => shop.items.map(({ key, quantity }) => [key, quantity]);
  return {
    page,
    context,
    origin,
    shop,
    seen,
    keys,
    renew: page.getByRole('button', { name: 'Renew prices', exact: true }),
  };
}
/** Page loads take longer than `expectEventually` waits. */
async function until(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check());
}
const untouched = [
  ['ordinary', 1],
  ['custom', 3],
];
const renewedCart = [
  ['ordinary', 1],
  ['renewed', 3],
];

test('opening the cart renews expired prices without a click or a message', async (t) => {
  for (const split of [false, true]) {
    const { page, origin, shop, seen, keys } = await expiredCart(t, { split });
    await page.goto(`${origin}/cart`);
    await until(() => shop.loads === 2);
    await page.locator('.insignia-cart-line-marker').waitFor();
    assert.deepEqual(keys(), renewedCart);
    assert.equal(await seen(), null, 'nothing asked for a review');
    await page.reload();
    await page.locator('.insignia-cart-line-marker').waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual([shop.renewals, shop.loads], [1, 3], 'a renewed cart stays as it is');
  }
});

for (const [name, answer, message] of [
  [
    'a changed price',
    { status: 409, json: { code: 'REVIEW_REQUIRED', message: 'Review', requestId: 'r' } },
    'Prices could not be renewed.',
  ],
  ['no answer', 'offline', 'Customization prices expired.'],
  ['a failing cart', undefined, 'Prices could not be renewed.'],
] as const)
  test(`a renewal without a click that meets ${name} shows the notice, and is not tried again`, async (t) => {
    const { page, origin, shop, keys, renew } = await expiredCart(t);
    shop.renew = async () => answer;
    if (!answer) shop.add = async () => 503;
    await page.goto(`${origin}/cart`);
    await page.getByText(message).waitFor();
    assert.equal(await renew.isVisible(), name === 'no answer');
    assert.deepEqual(keys(), untouched);
    // The next time this tab opens the cart, the buyer decides.
    await page.reload();
    await renew.waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual([shop.renewals, shop.loads], [1, 2]);
    shop.renew = shop.add = undefined;
    await renew.click();
    // A cart write without an answer may still land: only the Designer settles that, as after a click.
    if (name === 'a failing cart') return page.getByText('Prices could not be renewed.').waitFor();
    await until(() => shop.loads === 3);
    assert.deepEqual(keys(), renewedCart);
  });

test('two tabs that open the same expired cart renew it once', async (t) => {
  const { page, context, origin, shop, seen, keys } = await expiredCart(t);
  // Both tabs have read the expired cart before the first one writes.
  shop.renew = () => new Promise((resolve) => setTimeout(() => resolve(undefined), 1000));
  const other = await context.newPage();
  await Promise.all([page.goto(`${origin}/cart`), other.goto(`${origin}/cart`)]);
  await until(() => shop.loads === 4);
  await Promise.all([page, other].map((tab) => tab.locator('.insignia-cart-line-marker').waitFor()));
  assert.equal(shop.renewals, 1);
  assert.deepEqual(keys(), renewedCart);
  assert.deepEqual([await seen(), await seen(other)], [null, null]);
});

test('prices renew without a click only on the cart page and only for the browser that made the design', async (t) => {
  const product = await expiredCart(t);
  await product.page.goto(`${product.origin}/products/shirt`);
  await product.renew.waitFor();
  await product.page.waitForTimeout(300);
  assert.equal(product.shop.renewals, 0);
  assert.deepEqual(product.keys(), untouched);
  // The theme may still be sending what the buyer changed just now.
  const busy = await expiredCart(t, { active: true });
  await busy.page.goto(`${busy.origin}/cart`);
  await busy.renew.waitFor();
  assert.equal(busy.shop.renewals, 0);
  const stranger = await expiredCart(t, { session: false });
  await stranger.page.goto(`${stranger.origin}/cart`);
  await stranger.page.locator('.insignia-cart-review').waitFor();
  await stranger.page.waitForTimeout(300);
  assert.equal(stranger.shop.renewals, 0);
  assert.deepEqual(stranger.keys(), untouched);
});

test('a slow renewal says so, a click before it writes stops it and a click while it writes waits', async (t) => {
  const { page, origin, shop, keys, renew } = await expiredCart(t);
  let answer = () => {};
  shop.renew = () => new Promise((resolve) => (answer = () => resolve(undefined)));
  await page.goto(`${origin}/cart`);
  await renew.waitFor();
  assert.equal(await renew.isDisabled(), true);
  await page.evaluate(() =>
    document.querySelector('[name=checkout]')?.addEventListener('click', () => sessionStorage.setItem('checkout', '1')),
  );
  await page.getByRole('button', { name: 'Check out' }).click();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('checkout')), '1', 'checkout is never held up');
  answer();
  await page.locator('.insignia-cart-review button:enabled', { hasText: 'Renew prices' }).waitFor();
  assert.equal(shop.writes, 0);
  assert.deepEqual(keys(), untouched);

  const writing = await expiredCart(t);
  let write = () => {};
  writing.shop.add = () => new Promise((resolve) => (write = () => resolve(undefined)));
  await writing.page.goto(`${writing.origin}/cart`);
  await until(() => writing.shop.writes === 1);
  await writing.page.locator('cart-items a').first().click({ noWaitAfter: true });
  await writing.page.waitForTimeout(200);
  assert.equal(new URL(writing.page.url()).pathname, '/cart');
  write();
  await until(() => writing.shop.loads === 2);
  assert.deepEqual(writing.keys(), renewedCart);
});

test('without a renewal, the notice on the last day and after it says what is true', async (t) => {
  const html = await renderTheme(t, null);
  const page = await browserFixture(t);
  const line = (original_price: number, carrier: Parameters<typeof v3Line>[0]) => ({
    key: '222:a',
    product_id: 111,
    variant_id: 222,
    quantity: 1,
    original_price,
    properties: { _insignia_line_v3: v3Line({ signsBase: true, ...carrier }) },
  });
  let items = [line(995, { country: 'CA', validThroughDay: utcDay() })];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', items, attributes: {} } }));
  await page.route('**/apps/insignia/v1/config?*', (route) => route.fulfill({ json: {} }));
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await repair.getByText('Country or currency changed.').waitFor();
  // Its days can be over here and not yet in the shop's time zone.
  items = [line(995, { validThroughDay: utcDay() - 1 })];
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await repair.getByText('Customized items changed & need review.').waitFor();
  // A free decoration keeps its price after its days are over everywhere, but checkout refuses it: only the cart page
  // says so (#1301).
  items = [line(1745, { validThroughDay: utcDay() - 2 })];
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await repair.locator('.insignia-cart-review').waitFor({ state: 'detached' });
});

async function expectEventually(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check());
}

for (const [locale, expected] of [
  ['en.default', 'Customization isn’t available for your country or currency.'],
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

const companyCustomer = {
  name: 'Ada Buyer',
  current_company: { name: 'Acme Workwear' },
  current_location: { id: 77 },
};
const companyRefusal = 'Not available for your company. Contact the store to order.';

test('the theme only gives the company location a customer buys for, never who or which company (B2B)', async (t) => {
  const guest = await renderTheme(t, 'required', true);
  const shopper = await renderTheme(t, 'required', true, {
    customer: { name: 'Ada Buyer', current_company: null, current_location: null },
  });
  assert.doesNotMatch(guest, /company/);
  assert.equal(shopper, guest, 'an ordinary customer gets the same page as a guest');
  const company = await renderTheme(t, 'required', true, { customer: companyCustomer });
  assert.equal(company.match(/company-location="77"/g)?.length, 3, 'manual block, automatic placement and cart review');
  assert.equal(
    company.replace(/\s*company-location="77"/g, '').replace(/\s+/g, ' '),
    guest.replace(/\s+/g, ' '),
    'nothing else differs',
  );
});

test('Customise tells a company why its volume prices are not available, before any session (B2B)', async (t) => {
  for (const manual of [false, true]) {
    const html = await renderTheme(t, 'required', manual, { customer: companyCustomer });
    const page = await browserFixture(t);
    const sessions: string[] = [];
    await page.route('**/apps/insignia/v1/sessions?*', (route) => {
      sessions.push(route.request().url());
      return route.abort();
    });
    await page.route('**/apps/insignia/v1/config?*', (route) =>
      route.fulfill({ json: { ...shirtConfig, handle: 'shirt' } }),
    );
    await page.route('**/products/shirt.js', (route) =>
      route.fulfill({
        json: { variants: [{ id: 101, price: 900, quantity_price_breaks: [{ minimum_quantity: 10, price: 800 }] }] },
      }),
    );
    await page.evaluate(
      (markup) =>
        document.body.insertAdjacentHTML(
          'beforeend',
          `<section><product-form-component data-product-id="111"><form action="/cart/add"><input name="id" value="101"><button type="submit" name="add" class="button">Buy</button></form></product-form-component>${markup}</section>`,
        ),
      html,
    );
    const trigger = page.getByRole('button', { name: 'Customise & draw', exact: true });
    // Twice: closing the explanation leaves Customise working.
    for (let opening = 0; opening < 2; opening++) {
      await trigger.click();
      const dialog = page.locator('dialog[open]');
      await dialog.getByText(companyRefusal, { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('button').count(), 1, 'only Close');
      assert.equal(await page.locator('iframe').count(), 0);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }
    assert.deepEqual(sessions, [], manual ? 'manual block' : 'automatic placement');
    assert.equal(await page.locator('button[name=add]').isVisible(), false, 'required customization still applies');
  }
});

test('the cart asks a company to review items priced for another buyer, and says why it can’t customize them (B2B)', async (t) => {
  const html = await renderTheme(t, null, false, { customer: companyCustomer });
  const page = await browserFixture(t, [selectedFrameAssets()]);
  const customized = (companyLocationId?: string) => ({
    key: 'custom',
    product_id: 111,
    variant_id: 101,
    quantity: 1,
    original_price: 1745,
    properties: { _insignia_line_v3: v3Line({ validThroughDay: utcDay() + 2, companyLocationId }) },
  });
  const plain = { key: 'plain', product_id: 9, variant_id: 9, quantity: 1, original_price: 500, properties: {} };
  let items: Record<string, unknown>[] = [plain, customized('77')];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', items, attributes: {} } }));
  await page.route('**/cart/update.js', (route) => {
    const { updates = {} } = route.request().postDataJSON() as { updates?: Record<string, number> };
    items = items.filter((item) => updates[String(item.key)] !== 0);
    return route.fulfill({ json: { currency: 'USD', items, attributes: {} } });
  });
  await page.route('**/cart', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Cart</title>' }),
  );
  // Checkout can't sell at company prices here: the answer names no handle.
  await page.route('**/apps/insignia/v1/config?*', (route) => route.fulfill({ json: shirtConfig }));
  const read = page.waitForResponse('**/cart.js');
  await page.evaluate((markup) => document.body.insertAdjacentHTML('beforeend', markup), html);
  const repair = page.locator('insignia-cart-repair');
  await read;
  await page.waitForTimeout(200);
  assert.equal(await repair.getByRole('button').count(), 0, 'nothing to review');
  // Added before logging in, at a price that happens to match.
  items = [plain, customized()];
  await page.evaluate(() => window.dispatchEvent(new Event('insignia-cart-updated')));
  await repair.getByRole('button', { name: 'Review customized items', exact: true }).click();
  await page.locator('dialog[open]').getByText(companyRefusal, { exact: true }).waitFor();
  assert.deepEqual(await page.locator('dialog[open]').getByRole('button').allInnerTexts(), ['Close']);
  assert.equal(items.length, 2, 'the theme’s own cart controls remove an item');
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
