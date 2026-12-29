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
      // Firefox can dispatch pointerenter when the new button appears under the pointer.
      await page.mouse.move(0, 0);
      const firstRead = reads.length;
      await open(manual());
      assert.deepEqual(await state(page), [ON], 'nothing changes before it');
      assert.deepEqual(reads.slice(firstRead), [], `${way}: no request before intent`);
      if (way === 'mouse') await button.hover();
      else await page.keyboard.press('Tab');
      await turnedOff(page);
      assert.deepEqual(await state(page), [OFF], way);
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
      assert.deepEqual(reads.slice(firstRead), ['111'], `${way}: only the request the button already made`);
    }
  });

  test(`${engine.name()}, phone: a tap opens the window as today; the button is off and focused after closing it`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page, open } = await fixture(t, { engine, phone: true, answers: { '111': { ...leftOut, delay: 1500 } } });
    const button = page.locator('insignia-buyer > button');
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

for (const [engine, failure, next] of [
  [chromium, { ...leftOut, status: 500 }, leftOut],
  [firefox, { ...denied(), status: 503 }, { json: config }],
] as const) {
  test(`${engine.name()}: a ${failure.status} entitlement answer leaves Customize on and waits for Try again`, {
    timeout: BROWSER_TEST_TIMEOUT_MS,
  }, async (t) => {
    const { page, reads, answers } = await fixture(t, { engine, answers: { '111': failure } });
    await press(page);
    const screen = page.locator('dialog:modal');
    await screen.getByRole('alert').waitFor();
    assert.deepEqual(
      { button: await state(page), title: await screen.getByRole('heading').textContent() },
      { button: [ON], title: 'Customization couldn’t load' },
    );
    assert.deepEqual(reads, ['111']);

    answers['111'] = next;
    await screen.getByRole('button', { name: 'Try again', exact: true }).click();
    if (next === leftOut) {
      await screen.getByRole('heading', { name: 'You can’t customize this right now', exact: true }).waitFor();
      assert.equal(await screen.getByRole('button', { name: 'Try again', exact: true }).count(), 0);
      await turnedOff(page);
      assert.deepEqual(await state(page), [OFF]);
    } else {
      await designer(page).locator('.app').waitFor();
      assert.deepEqual(await state(page), [ON]);
    }
    assert.deepEqual(reads, ['111', '111']);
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
    assert.equal(
      await page.getByRole('button', { name: 'Try again', exact: true }).count(),
      text === TRY_AGAIN ? 1 : 0,
    );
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
  await page.locator('#product').evaluate(
    (section, html) => {
      section.innerHTML = html;
    },
    form.replace('101', '102'),
  );
  await page.locator(product).waitFor({ state: 'attached' });
  await corrected(product);
  await page.locator(`${product} > button`).evaluate((button) => {
    button.textContent = 'Personalise';
    button.removeAttribute('aria-disabled');
  });
  await corrected(product);
  await page.locator('#quick').evaluate((element, html) => {
    element.innerHTML = html;
  }, manual());
  await corrected('#quick insignia-buyer');
  await page.locator('#quick insignia-buyer').evaluate((element) => element.setAttribute('product-id', '222'));
  assert.deepEqual(await state(page, '#quick insignia-buyer'), [ON]);
  await page.locator('#quick insignia-buyer > button').click();
  await designer(page).locator('.app').waitFor();
});

const stickyBar =
  '<sticky-add-to-cart data-product-id="111"><button name="add">Add</button></sticky-add-to-cart><insignia-theme-integration product-id="111" known-required proxy-base="/apps/insignia" country="US" market-id="42" trigger-label="Personalise" unavailable-label="Niet beschikbaar" unavailable-message="Personaliseren niet beschikbaar"></insignia-theme-integration>';

test('sticky bar: a Designer that cannot load stays reported when the configuration answers later', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, reads, open } = await fixture(t, { answers: { '111': { json: config, delay: 700 } } });
  await page.route('**/src/designer/modal.ts*', (route) => route.abort());
  await open(stickyBar);
  await page.locator('insignia-buyer > button').click();
  await page.getByRole('button', { name: 'Niet beschikbaar', exact: true }).waitFor();
  await page.waitForTimeout(1500);
  assert.deepEqual(reads, ['111']);
  assert.deepEqual(await state(page), ['Niet beschikbaar|on']);
  assert.equal(await page.getByRole('alert').textContent(), 'Personaliseren niet beschikbaar');
});

test('sticky bar: a retry that opens the Designer brings the button text back', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, open } = await fixture(t, { answers: { '111': { json: config } } });
  await page.route(
    '**/src/designer/modal.ts*',
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.abort();
    },
    { times: 1 },
  );
  await open(stickyBar);
  await page.locator('insignia-buyer > button').click();
  await page.getByRole('button', { name: 'Niet beschikbaar', exact: true }).waitFor();
  await page.locator('insignia-buyer > button').click();
  await designer(page).locator('.app').waitFor();
  assert.deepEqual(await state(page), [ON]);
  assert.equal(await page.locator('insignia-buyer').getByRole('alert').count(), 0);
});

test('two quick taps on two cards open one window', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page, open } = await fixture(t, {
    phone: true,
    answers: { '111': { json: config, delay: 700 }, '222': { json: { ...config, productId: '222' }, delay: 700 } },
  });
  await open(manual() + manual('222'));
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
