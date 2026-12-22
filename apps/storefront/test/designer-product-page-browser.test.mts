import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type BrowserType, chromium, firefox, type Page } from 'playwright';
import { blueShirtConfig } from './buyer-configs.mts';
import { createStorefrontTestServer, previewPhoto, selectedFrameAssets, serverPort } from './support.mts';

/** The Designer and the product page around it: the browser's Back button, and the variant and quantity it starts with. */
const BROWSER_TEST_TIMEOUT_MS = 60_000;
const config = { ...blueShirtConfig, title: 'Back shirt', shopCurrency: 'USD' };

/** A page visited earlier, then a product page whose theme keeps its filters in history state, as Dawn does. */
async function fixture(t: TestContext, engine: BrowserType, configStatus = 200) {
  const server = await createStorefrontTestServer({
    plugins: [selectedFrameAssets()],
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await server.listen();
  const browser = await engine.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await server.close();
  });
  const page = await browser.newPage();
  await page.route('**/apps/insignia/**', (route) => {
    if (new URL(route.request().url()).pathname.endsWith('/v1/sessions'))
      return route.fulfill({
        json: {
          capability: 'abc.def',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    return configStatus === 200
      ? route.fulfill({ json: config })
      : route.fulfill({
          status: configStatus,
          json: { code: 'UNSUPPORTED_MARKET', message: 'Unsupported', requestId: 'r' },
        });
  });
  await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items: [], currency: 'USD', attributes: {} } }));
  const origin = `http://127.0.0.1:${serverPort(server.httpServer)}`;
  await page.goto(`${origin}/?earlier`);
  await page.goto(`${origin}/?variant=222`);
  await renderTheme(page);
  return { page, origin };
}

async function renderTheme(page: Page, attributes = '') {
  await page.evaluate(async (extra) => {
    await customElements.whenDefined('insignia-buyer');
    document.body.innerHTML = `<insignia-buyer product-id="111" country="US" ${extra}></insignia-buyer>`;
    history.replaceState({ theme: 'state' }, '');
    Reflect.set(window, 'themeRenders', 0);
    // Another filter renders the product grid again, trigger included.
    addEventListener('popstate', (event) => {
      if (event.state?.theme === 'state') return;
      Reflect.set(window, 'themeRenders', Reflect.get(window, 'themeRenders') + 1);
      document.body.innerHTML = '<p>Rendered again</p>';
    });
  }, attributes);
}

const trigger = (page: Page) => page.locator('insignia-buyer button');
async function open(page: Page) {
  await trigger(page).click();
  await page.waitForFunction(
    () => document.querySelector<HTMLIFrameElement>('dialog:modal > iframe[srcdoc]')?.style.visibility === 'visible',
  );
}
const designer = (page: Page) => page.frameLocator('dialog:modal > iframe');
const closed = (page: Page) => page.waitForFunction(() => !document.querySelector('dialog:modal'));
/** The page is on its own entry again, the theme rendered nothing, and the shopper is back on the trigger. */
async function assertPageRestored(page: Page) {
  await page.waitForFunction(() => !history.state?.insigniaDesigner);
  assert.deepEqual(await page.evaluate(() => ({ state: history.state, theme: Reflect.get(window, 'themeRenders') })), {
    state: { theme: 'state' },
    theme: 0,
  });
  assert.equal(await trigger(page).evaluate((button) => button === document.activeElement), true);
}
/** Artwork comes before Quantities. */
async function openQuantities(page: Page) {
  const ui = designer(page);
  await ui.getByRole('button', { name: 'Add artwork', exact: true }).first().click();
  const card = ui.locator('article.print-card').first();
  const heading = card.locator('.print-card-heading');
  if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
  await card.locator('.artwork-choice').click();
  await ui.getByRole('button', { name: 'Provide artwork later', exact: true }).click();
  await ui.getByRole('button', { name: 'Choose quantities', exact: true }).click();
}
/** The browser's own buttons: a same-page step gives no navigation to wait for. */
const step = (page: Page, delta: -1 | 1) => page.evaluate((by) => history.go(by), delta);
const left = (page: Page) => page.waitForURL(/\?earlier$/);

for (const engine of [chromium, firefox]) {
  test(`${engine.name()}: Back closes an untouched Designer, Forward does nothing and the next Back leaves the page`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page } = await fixture(t, engine);
    await open(page);
    await step(page, -1);
    await closed(page);
    await assertPageRestored(page);
    await step(page, 1);
    await page.waitForTimeout(300);
    await assertPageRestored(page);
    // Closed another way: the entry goes as well.
    await open(page);
    await designer(page).getByRole('button', { name: 'Close customizer', exact: true }).click();
    await closed(page);
    await assertPageRestored(page);
    await step(page, -1);
    await left(page);
  });

  test(`${engine.name()}: Back asks about an unsaved design and keeps working while it stays open`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page } = await fixture(t, engine);
    await open(page);
    await designer(page)
      .locator('input[inputmode=numeric]')
      .first()
      .waitFor({ state: 'attached' })
      .catch(() => {});
    await openQuantities(page);
    await designer(page).locator('input[inputmode=numeric]:enabled').first().fill('4');
    const question = designer(page).getByRole('heading', { name: 'Close customization?', exact: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      await step(page, -1);
      await question.waitFor();
      // Another Back closes the question again, as Escape does; the design stays.
      if (attempt) await step(page, -1);
      else await designer(page).getByRole('button', { name: 'Keep editing', exact: true }).click();
      await question.waitFor({ state: 'detached' });
      assert.equal(await designer(page).locator('input[inputmode=numeric]:enabled').first().inputValue(), '4');
    }
    await step(page, -1);
    await question.waitFor();
    await designer(page).getByRole('button', { name: 'Close customization', exact: true }).click();
    await closed(page);
    await assertPageRestored(page);
  });

  for (const way of ['Close', 'Back', 'reload'] as const)
    test(`${engine.name()}: a variant URL the theme writes late survives ${way}, without an extra Back step`, {
      timeout: BROWSER_TEST_TIMEOUT_MS,
    }, async (t) => {
      const { page } = await fixture(t, engine);
      await open(page);
      // Dawn writes the URL once its section fetch is done, which can be after the Designer opened.
      await page.evaluate(() => {
        document.querySelector('insignia-buyer')?.setAttribute('data-shown-variant', '333');
        history.replaceState({ theme: 'state' }, '', '/?variant=333');
      });
      await page.waitForFunction(() => history.state?.insigniaDesigner);
      if (way === 'reload') {
        await page.reload();
        await page.waitForFunction(() => history.state && !history.state.insigniaDesigner);
      } else {
        if (way === 'Back') await step(page, -1);
        else await designer(page).getByRole('button', { name: 'Close customizer', exact: true }).click();
        await closed(page);
        await assertPageRestored(page);
        assert.equal(await page.locator('insignia-buyer').getAttribute('data-shown-variant'), '333');
      }
      await page.waitForURL(/\/\?variant=333$/);
      await step(page, -1);
      await left(page);
    });

  test(`${engine.name()}: Close right after the theme replaced the history state leaves no extra Back step`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page } = await fixture(t, engine);
    await open(page);
    // In one task, so before the entry is read again.
    await page.evaluate(() => {
      history.replaceState({ theme: 'state' }, '', '/?variant=333');
      document
        .querySelector<HTMLIFrameElement>('dialog:modal > iframe')
        ?.contentDocument?.querySelector<HTMLButtonElement>('button[aria-label="Close customizer"]')
        ?.click();
    });
    await closed(page);
    await page.waitForURL(/\/\?variant=333$/);
    await assertPageRestored(page);
    await step(page, -1);
    await left(page);
  });

  test(`${engine.name()}: a page reloaded with the Designer open needs one Back to leave`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page } = await fixture(t, engine);
    await open(page);
    await page.reload();
    await page.waitForFunction(() => history.state?.theme === 'state' && !history.state.insigniaDesigner);
    assert.match(page.url(), /\?variant=222$/);
    await step(page, -1);
    await left(page);
  });
}

test('a theme iframe that takes our step back does not stop Back from closing the next Designer', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page } = await fixture(t, chromium);
  await open(page);
  // A chat or video in the theme navigates, which adds an entry of its own on top.
  await page.evaluate(async () => {
    const chat = document.createElement('iframe');
    chat.src = '/?chat=1';
    document.body.append(chat);
    await new Promise((resolve) => chat.addEventListener('load', resolve, { once: true }));
    chat.contentWindow?.history.pushState(null, '', '/?chat=2');
  });
  await designer(page).getByRole('button', { name: 'Close customizer', exact: true }).click();
  await closed(page);
  await page.waitForTimeout(700);
  await open(page);
  await step(page, -1);
  await closed(page);
  assert.match(page.url(), /\?variant=222$/);
});

test('a history state the theme keeps as text stays as it was', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page } = await fixture(t, chromium);
  await page.evaluate(() => history.replaceState('theme text', ''));
  await open(page);
  await designer(page).getByRole('button', { name: 'Close customizer', exact: true }).click();
  await closed(page);
  await page.waitForFunction(() => history.state === 'theme text');
});

test('Back closes the unsupported-country message', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page } = await fixture(t, chromium, 422);
  await trigger(page).click();
  await page.getByText('Try another country or currency if this store offers one.').waitFor();
  await step(page, -1);
  await closed(page);
  await assertPageRestored(page);
});

test('Back closes the cart repair view', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page, origin } = await fixture(t, chromium, 422);
  await page.goto(`${origin}/?cart`);
  await renderTheme(page, 'repair');
  await open(page);
  await designer(page).getByRole('button', { name: 'Close', exact: true }).waitFor();
  await step(page, -1);
  await closed(page);
  await assertPageRestored(page);
});

test('Back and Close both leave the explanation for a company buyer, on the product page and in the cart (B2B)', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, origin } = await fixture(t, chromium);
  // The configuration names no handle, so checkout can't sell at a company's prices.
  const reason =
    "This product can't be customized for your company, for example because it has volume prices or a quantity rule. We didn't change your cart.";
  await renderTheme(page, 'company-location="77"');
  for (const way of ['Back', 'Close'] as const) {
    await trigger(page).click();
    await page.getByText(reason, { exact: true }).waitFor();
    if (way === 'Back') await step(page, -1);
    else await page.locator('dialog:modal').getByRole('button').click();
    await closed(page);
    await assertPageRestored(page);
  }
  await page.goto(`${origin}/?cart`);
  await renderTheme(page, 'repair company-location="77"');
  for (const way of ['Back', 'Close'] as const) {
    await open(page);
    await designer(page).getByText(reason, { exact: true }).waitFor();
    if (way === 'Back') await step(page, -1);
    else await designer(page).getByRole('button', { name: 'Close', exact: true }).click();
    await closed(page);
    await assertPageRestored(page);
  }
  // No Designer entry is left behind: one Back leaves the cart.
  await step(page, -1);
  await page.waitForURL(/\?variant=222$/);
});

test('a fresh design starts with the variant and quantity of the product form', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page } = await fixture(t, chromium);
  const quantity = designer(page).locator('input[inputmode=numeric]:enabled').first();
  for (const [form, expected] of [
    // Dawn: a form for instalments without a quantity comes first, and the quantity field stands outside its form.
    [
      '<form action="/cart/add"><input name="id" value="222"></form><input name="quantity" form="buy" value="3" max="5">' +
        '<form action="/cart/add" id="buy"><input name="id" value="222"></form>',
      '3',
    ],
    // The variant's purchase limit, as the theme writes it on the field.
    ['<form action="/cart/add"><input name="id" value="222"><input name="quantity" value="9" max="5"></form>', '5'],
    ['<form action="/cart/add"><input name="id" value="222"></form>', '1'],
    ['<form action="/cart/add"><input name="id" value=""></form>', '0'],
  ] as const) {
    await page.evaluate((markup) => {
      history.replaceState({ theme: 'state' }, '', '/?product');
      document.body.innerHTML = `<main>${markup}<insignia-buyer product-id="111" country="US"></insignia-buyer></main>`;
    }, form);
    await open(page);
    await openQuantities(page);
    assert.equal(await quantity.inputValue(), expected);
  }
});
