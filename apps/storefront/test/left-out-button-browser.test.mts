import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type BrowserType, chromium, firefox, type Page } from 'playwright';
import { blueShirtConfig } from './buyer-configs.mts';
import {
  createStorefrontTestServer,
  eligibilityAnswer,
  previewPhoto,
  selectedFrameAssets,
  serverPort,
} from './support.mts';

/** #1332: the button of a product the shop's plan leaves out reads "Unavailable" once the server is certain. */
const BROWSER_TEST_TIMEOUT_MS = 60_000;
const config = { ...blueShirtConfig, title: 'Cap', shopCurrency: 'USD' };
type Answer = { status?: number; json?: unknown; body?: string; delay?: number; abort?: boolean };
const denied = (details?: object): Answer => ({
  status: 403,
  json: { code: 'ENTITLEMENT_DENIED', message: 'Customization is unavailable.', requestId: 'r', ...details },
});
const leftOut = denied({ details: { reason: 'NOT_IN_PLAN' } });

const manual = (id = '111', attributes = '') =>
  `<insignia-buyer product-id="${id}" proxy-base="/apps/insignia" country="US" market-id="42" trigger-label="Personalise" unavailable-label="Niet beschikbaar" style="display:contents" ${attributes}><button type="button" slot="trigger" class="button">Personalise</button></insignia-buyer>`;

async function fixture(
  t: TestContext,
  options: { engine?: BrowserType; phone?: boolean; answers?: Record<string, Answer> } = {},
) {
  const { engine = chromium, phone = false, answers = { '111': leftOut } } = options;
  const server = await createStorefrontTestServer({
    plugins: [selectedFrameAssets()],
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  let browser: Awaited<ReturnType<BrowserType['launch']>> | undefined;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  await server.listen();
  browser = await engine.launch({ headless: true });
  const page = await (
    await browser.newContext({
      hasTouch: phone,
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    })
  ).newPage();
  page.setDefaultTimeout(15_000);
  const reads: string[] = [];
  await page.route('**/cart.js', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('https://preview.example/**', (route) => route.fulfill(previewPhoto));
  await page.route('**/apps/insignia/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/v1/eligibility')) return route.fulfill(eligibilityAnswer(url.href, () => true));
    if (url.pathname.endsWith('/v1/sessions'))
      return route.fulfill({
        json: {
          capability: 'abc.def',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    const id = url.searchParams.get('productId') ?? '';
    reads.push(id);
    const { delay = 0, abort, ...answer } = answers[id] ?? { json: config };
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    // The page may have reloaded or closed meanwhile.
    await (abort ? route.abort() : route.fulfill(answer)).catch(() => {});
  });
  const open = async (markup: string) => {
    await page.goto(`http://127.0.0.1:${serverPort(server.httpServer)}`);
    await page.evaluate(async (html) => {
      await customElements.whenDefined('insignia-buyer');
      const main = document.querySelector('main');
      if (main) main.innerHTML = html;
    }, markup);
  };
  await open(manual());
  return { page, reads, answers, open };
}

const state = (page: Page, selector = 'insignia-buyer') =>
  page
    .locator(`${selector} > button[slot="trigger"]`)
    .evaluateAll((buttons) =>
      buttons.map((button) => `${button.textContent?.trim()}|${button.getAttribute('aria-disabled') ?? 'on'}`),
    );
const OFF = 'Niet beschikbaar|true';
const ON = 'Personalise|on';
const turnedOff = (page: Page, count = 1) =>
  page.waitForFunction(
    (count) => document.querySelectorAll('insignia-buyer > button[aria-disabled="true"]').length === count,
    count,
  );
const NOT_NOW = 'Customization is closed for this product.';
const TRY_AGAIN = 'Try again in a moment.';
const designer = (page: Page) => page.frameLocator('dialog:modal > iframe[srcdoc]');
const windowShown = (page: Page) => page.locator('dialog:modal').waitFor();

const press = (page: Page, index = 0) =>
  page
    .locator('insignia-buyer > button')
    .nth(index)
    .evaluate((button: HTMLButtonElement) => button.click());
const close = async (page: Page) => {
  await page.locator('dialog:modal').getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('dialog:modal').waitFor({ state: 'detached' });
};

for (const engine of [chromium, firefox]) {
  test(`${engine.name()}: pointing at the button or focusing it turns it off, and a click then does nothing`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page, reads, open } = await fixture(t, { engine });
    const button = page.locator('insignia-buyer > button');
    for (const way of ['mouse', 'keyboard'] as const) {
      await open(manual());
      await page.mouse.move(0, 0);
      assert.deepEqual(await state(page), [ON], 'nothing changes before it');
      reads.length = 0;
      if (way === 'mouse') await button.hover();
      else await page.keyboard.press('Tab');
      await turnedOff(page);
      assert.deepEqual(await state(page), [OFF], way);
      // It is read out, and the keyboard keeps its place.
      await page.waitForFunction(
        () =>
          document.querySelector('insignia-buyer')?.shadowRoot?.querySelector('[role=status]')?.textContent ===
          'Niet beschikbaar',
      );
      if (way === 'mouse') await page.mouse.down().then(() => page.mouse.up());
      else {
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Niet beschikbaar');
        await page.keyboard.press('Enter');
      }
      await page.waitForTimeout(500);
      assert.equal(await button.getAttribute('aria-busy'), null);
      assert.equal(await page.locator('dialog:modal').count(), 0, `${way}: no window`);
      assert.deepEqual(reads, ['111'], `${way}: only the request the button already made`);
    }
  });

  test(`${engine.name()}, phone: a tap opens the window as today; the button is off and focused after closing it`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page, open } = await fixture(t, { engine, phone: true, answers: { '111': { ...leftOut, delay: 1500 } } });
    const button = page.locator('insignia-buyer > button');
    // A real tap, and a click without a press before it, as a screen reader sends.
    for (const act of [() => button.tap(), () => press(page)]) {
      await open(manual());
      await act();
      await windowShown(page);
      await page.getByText(NOT_NOW, { exact: true }).waitFor();
      assert.deepEqual(await state(page), [OFF], 'behind the window');
      await close(page);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Niet beschikbaar');
      await press(page);
      await page.waitForTimeout(300);
      assert.equal(await page.locator('dialog:modal').count(), 0);
    }
  });
}

test('only that answer turns the button off: another refusal, an outage or an older server leaves it on', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, answers, open } = await fixture(t);
  const others: Record<string, Answer & { text?: string }> = {
    'an older server, or an uncertain refusal': { ...denied(), text: NOT_NOW },
    'an unknown reason': { ...denied({ details: { reason: 'SOMETHING_NEW' } }), text: NOT_NOW },
    'the reason on another code': {
      status: 410,
      json: { code: 'PRODUCT_UNAVAILABLE', message: '', requestId: 'r', details: { reason: 'NOT_IN_PLAN' } },
      text: NOT_NOW,
    },
    outage: { status: 503, json: { code: 'UNAVAILABLE', message: '', requestId: 'r' } },
    'no JSON': { status: 403, body: '<html>' },
    'no connection': { abort: true },
  };
  for (const [name, { text = TRY_AGAIN, ...answer }] of Object.entries(others)) {
    answers['111'] = answer;
    await open(manual());
    await page.mouse.move(0, 0);
    await page.locator('insignia-buyer > button').click();
    await page.getByText(text, { exact: true }).waitFor();
    assert.deepEqual(await state(page), [ON], name);
  }
});

test('an answer that comes after closing the loading screen brings no message back', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, answers, open } = await fixture(t);
  for (const answer of [denied(), { status: 503, json: { code: 'UNAVAILABLE', message: '', requestId: 'r' } }]) {
    answers['111'] = { ...answer, delay: 1000 };
    await open(manual());
    const answered = page.waitForResponse((response) => response.url().includes('/config'));
    await press(page);
    await page.locator('dialog:modal').getByRole('button', { name: 'Close customizer', exact: true }).click();
    await (await answered).finished();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('dialog').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '', 'the page scrolls again');
  }
});

test('after a reload a plan that includes the product works at once', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, answers, open } = await fixture(t);
  await page.locator('insignia-buyer > button').hover();
  await turnedOff(page);
  assert.equal(
    await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])),
    '[{},{},""]',
    'nothing is stored',
  );
  await page.mouse.move(0, 0);
  await open(manual());
  assert.deepEqual(await state(page), [ON]);
  await press(page);
  await page.getByText(NOT_NOW, { exact: true }).waitFor();
  assert.deepEqual(await state(page), [OFF]);
  delete answers['111'];
  await open(manual());
  await press(page);
  await designer(page).locator('.app').waitFor();
  assert.deepEqual(await state(page), [ON]);
});

test("the product's buttons on the page follow: product page, sticky bar and card; a button drawn later asks again", {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, reads, open } = await fixture(t);
  const card = (id: string) =>
    `<quick-add-component data-product-id="${id}"><button name="add"><svg viewBox="0 0 1 1"><path d="M0 0"/></svg>Add</button></quick-add-component>`;
  const form =
    '<form action="/cart/add"><input name="product-id" value="111"><input name="id" value="101"><button type="submit" name="add">Add</button></form>';
  await open(
    `<section id="product">${form}</section><sticky-add-to-cart data-product-id="111"><button name="add">Add</button></sticky-add-to-cart>${card('111')}${card('222')}<div id="quick"></div><insignia-theme-integration proxy-base="/apps/insignia" country="US" market-id="42" trigger-label="Personalise" unavailable-label="Niet beschikbaar"></insignia-theme-integration>`,
  );
  await page.waitForFunction(() => document.querySelectorAll('insignia-buyer').length === 4);
  await page.locator('quick-add-component[data-product-id="111"] insignia-buyer > button').hover();
  await turnedOff(page, 3);
  assert.deepEqual(await state(page, '[data-product-id="222"] insignia-buyer'), [ON]);
  assert.equal(await page.locator('[data-product-id="111"] insignia-buyer svg').count(), 1, 'the theme icon stays');
  assert.deepEqual(reads, ['111']);
  const product = '#product insignia-buyer';
  const corrected = async (selector: string) => {
    assert.deepEqual(await state(page, selector), [ON], 'drawn again');
    await page.mouse.move(0, 0);
    await page.locator(`${selector} > button`).hover();
    await page.locator(`${selector} > button[aria-disabled="true"]`).waitFor();
    assert.deepEqual(await state(page, selector), [OFF]);
  };
  // The theme draws the product again for another variant.
  await page.locator('#product').evaluate(
    (section, html) => {
      section.innerHTML = html;
    },
    form.replace('101', '102'),
  );
  await page.locator(product).waitFor({ state: 'attached' });
  await corrected(product);
  // It writes its own text and attributes back into the same button.
  await page.locator(`${product} > button`).evaluate((button) => {
    button.textContent = 'Personalise';
    button.removeAttribute('aria-disabled');
  });
  await corrected(product);
  // A quick view that opens, and then shows another product.
  await page.locator('#quick').evaluate((element, html) => {
    element.innerHTML = html;
  }, manual());
  await corrected('#quick insignia-buyer');
  await page.locator('#quick insignia-buyer').evaluate((element) => element.setAttribute('product-id', '222'));
  assert.deepEqual(await state(page, '#quick insignia-buyer'), [ON]);
  await page.locator('#quick insignia-buyer > button').click();
  await designer(page).locator('.app').waitFor();
});

test('two quick taps on two cards open one window', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page, open } = await fixture(t, {
    phone: true,
    answers: { '111': { json: config, delay: 700 }, '222': { json: { ...config, productId: '222' }, delay: 700 } },
  });
  await open(manual() + manual('222'));
  // The window's code is loaded already, so only the answers are slow.
  await page.evaluate(() => import('/src/designer/modal.ts' as string));
  const second = await page.locator('insignia-buyer > button').nth(1).boundingBox();
  assert.ok(second);
  await page.locator('insignia-buyer > button').first().tap();
  await page.waitForTimeout(300);
  await page.touchscreen.tap(second.x + second.width / 2, second.y + second.height / 2);
  await designer(page).locator('.app').waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('dialog:modal').count(), 1);
});

test('cart repair of a product the plan leaves out stays as today', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page, open } = await fixture(t);
  await open(manual('111', 'repair'));
  await page.locator('insignia-buyer > button').click();
  await windowShown(page);
  await page.waitForTimeout(300);
  assert.deepEqual(await state(page), [ON]);
});
