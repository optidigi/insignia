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
  options: { engine?: BrowserType; phone?: boolean; answers?: Record<string, Answer>; realWait?: boolean } = {},
) {
  const { engine = chromium, phone = false, answers = { '111': leftOut }, realWait = false } = options;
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
  // Every dialog the page ever opens, however briefly.
  await page.addInitScript(() => {
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      document.documentElement.dataset.opened = 'yes';
      show.call(this);
    };
  });
  // The 1 second a click waits for the answer is longer here, so a busy test machine isn't a slow answer.
  if (!realWait)
    await page.addInitScript(() => {
      const timer = window.setTimeout.bind(window);
      Object.assign(window, {
        setTimeout: (run: TimerHandler, ms?: number, ...rest: unknown[]) =>
          timer(run, ms === 1000 ? 20_000 : ms, ...rest),
      });
    });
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
const opened = (page: Page) => page.evaluate(() => document.documentElement.dataset.opened === 'yes');
const TODAY = "Customization isn't available for this product right now.";
const unavailableWindow = (page: Page) => page.frameLocator('dialog:modal > iframe[srcdoc]');
const windowShown = (page: Page) => page.locator('dialog:modal').waitFor();

for (const engine of [chromium, firefox])
  for (const phone of [false, true])
    test(`${engine.name()}, ${phone ? 'phone' : 'wide'}: pointing at, tapping or focusing the button turns it off, without a window`, {
      timeout: BROWSER_TEST_TIMEOUT_MS,
    }, async (t) => {
      const { page, reads, open } = await fixture(t, { engine, phone });
      const button = page.locator('insignia-buyer > button');
      const ways: Record<string, () => Promise<void>> = phone
        ? { tap: () => button.tap() }
        : {
            hover: () => button.hover(),
            click: () => button.click(),
            keyboard: async () => {
              await page.keyboard.press('Tab');
              await page.keyboard.press('Enter');
            },
            'a click without pointing first, as a screen reader sends': () =>
              button.evaluate((element: HTMLButtonElement) => element.click()),
          };
      for (const [way, act] of Object.entries(ways)) {
        await open(manual());
        await page.mouse.move(0, 0);
        assert.deepEqual(await state(page), [ON], `${way}: nothing changes before it`);
        reads.length = 0;
        await act();
        await turnedOff(page);
        assert.deepEqual(await state(page), [OFF], way);
        // It is read out, and the keyboard keeps its place.
        await page.waitForFunction(
          () =>
            document.querySelector('insignia-buyer')?.shadowRoot?.querySelector('[role=status]')?.textContent ===
            'Niet beschikbaar',
        );
        if (way === 'keyboard')
          assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Niet beschikbaar');
        // Another press does nothing and asks nothing.
        await button.evaluate((element: HTMLButtonElement) => element.click());
        await page.waitForTimeout(1200);
        assert.equal(await button.getAttribute('aria-busy'), null);
        assert.equal(await opened(page), false, `${way}: no window`);
        assert.deepEqual(reads, ['111'], `${way}: one request, the one it already made`);
      }
    });

test('a slow answer opens the window as today; the button turns off behind it', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page } = await fixture(t, { realWait: true, answers: { '111': { ...leftOut, delay: 2500 } } });
  await page.locator('insignia-buyer > button').click();
  await windowShown(page);
  assert.equal((await state(page))[0]?.startsWith('Personalise'), true);
  await unavailableWindow(page).getByText(TODAY).waitFor();
  await unavailableWindow(page).getByRole('button', { name: 'Close', exact: true }).last().click();
  await page.locator('dialog:modal').waitFor({ state: 'detached' });
  assert.deepEqual(await state(page), [OFF]);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Niet beschikbaar');
});

test('only that answer turns the button off: another refusal, an outage or an older server leaves it as today', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, answers, open } = await fixture(t);
  const others: Record<string, Answer> = {
    'an older server, or an uncertain refusal': denied(),
    'an unknown reason': denied({ details: { reason: 'SOMETHING_NEW' } }),
    'the reason on another code': {
      status: 410,
      json: { code: 'PRODUCT_UNAVAILABLE', message: '', requestId: 'r', details: { reason: 'NOT_IN_PLAN' } },
    },
    outage: { status: 503, json: { code: 'UNAVAILABLE', message: '', requestId: 'r' } },
    'no JSON': { status: 403, body: '<html>' },
    'no connection': { abort: true },
  };
  for (const [name, answer] of Object.entries(others)) {
    answers['111'] = answer;
    await open(manual());
    await page.mouse.move(0, 0);
    await page.locator('insignia-buyer > button').click();
    await windowShown(page);
    await unavailableWindow(page).getByText(TODAY).waitFor();
    assert.deepEqual(await state(page), [ON], name);
  }
});

test('after a reload the button is on again and a bigger plan works at once', {
  timeout: BROWSER_TEST_TIMEOUT_MS,
}, async (t) => {
  const { page, answers, open } = await fixture(t);
  await page.locator('insignia-buyer > button').click();
  await turnedOff(page);
  assert.equal(
    await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])),
    '[{},{},""]',
    'nothing is stored',
  );
  delete answers['111'];
  await open(manual());
  assert.deepEqual(await state(page), [ON]);
  await page.locator('insignia-buyer > button').click();
  await page.frameLocator('dialog:modal > iframe[srcdoc]').locator('.app').waitFor();
});

test('every button of the product follows: card, sticky bar, quick view and a variant change; other products do not', {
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
  // From a card.
  await page.locator('quick-add-component[data-product-id="111"] insignia-buyer > button').click();
  await turnedOff(page, 3);
  assert.deepEqual(await state(page, '[data-product-id="222"] insignia-buyer'), [ON]);
  assert.equal(
    await page.locator('quick-add-component[data-product-id="111"] insignia-buyer svg').count(),
    1,
    'the theme icon stays',
  );
  // A theme that draws the product again for another variant, and one that writes the old text back.
  await page.evaluate(
    (html) => {
      const section = document.querySelector('#product');
      if (section) section.innerHTML = html;
    },
    form.replace('101', '102'),
  );
  await page.waitForFunction(() => document.querySelector('#product insignia-buyer > button[aria-disabled="true"]'));
  assert.deepEqual(await state(page, '#product insignia-buyer'), [OFF]);
  await page.locator('#product insignia-buyer > button').evaluate((button) => {
    button.textContent = 'Personalise';
    button.removeAttribute('aria-disabled');
  });
  assert.deepEqual(await state(page, '#product insignia-buyer'), [OFF]);
  // A quick view, and the same one showing another product.
  await page.locator('#quick').evaluate((element, html) => {
    element.innerHTML = html;
  }, manual());
  assert.deepEqual(await state(page, '#quick insignia-buyer'), [OFF]);
  await page.locator('#quick insignia-buyer').evaluate((element) => element.setAttribute('product-id', '222'));
  assert.deepEqual(await state(page, '#quick insignia-buyer'), [ON]);
  assert.equal(await opened(page), false);
  assert.deepEqual(reads, ['111']);
  await page.locator('#quick insignia-buyer > button').click();
  await page.frameLocator('dialog:modal > iframe[srcdoc]').locator('.app').waitFor();
});

test('cart repair of a product the plan leaves out stays as today', { timeout: BROWSER_TEST_TIMEOUT_MS }, async (t) => {
  const { page, open } = await fixture(t);
  await open(manual('111', 'repair'));
  await page.locator('insignia-buyer > button').click();
  await windowShown(page);
  await page.waitForTimeout(300);
  assert.deepEqual(await state(page), [ON]);
});
