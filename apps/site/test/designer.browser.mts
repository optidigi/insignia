import { strict as assert } from 'node:assert';
import test, { type TestContext } from 'node:test';
import { type BrowserType, chromium, firefox, type Page } from 'playwright';
import { startPreview, visit } from './preview.mts';

async function openSite(t: TestContext, engine: BrowserType, viewport = { width: 1440, height: 940 }) {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce', colorScheme: 'light' });
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  // Something to go back to.
  await page.goto(origin + '/privacy');
  await visit(page, origin);
  return page;
}
const designer = (page: Page) => page.frameLocator('iframe');
const amount = (page: Page, size: string) => designer(page).locator(`#quantity-3-${size}`);
const card = async (page: Page) => (await page.locator('.mini').innerText()).split(/\s*\n\s*/).filter(Boolean);
const closed = (page: Page) => page.locator('dialog').waitFor({ state: 'hidden' });
const next = (page: Page) => designer(page).locator('.panel-footer .primary-button').click();
async function open(page: Page) {
  await page.locator('.launch').click();
  await designer(page).locator('.inline-artwork').first().waitFor();
}

test('Add to cart shows the order on the page, with every original, until the design changes', async (t) => {
  const page = await openSite(t, chromium);
  await open(page);
  const ui = designer(page);
  await ui.getByRole('button', { name: 'Choose Mint', exact: true }).click();
  await ui.getByRole('button', { name: 'Add artwork', exact: true }).click();
  await ui
    .getByRole('dialog')
    .getByRole('button', { name: /^Left sleeve/ })
    .click();
  await ui
    .getByRole('dialog')
    .getByRole('button', { name: /Ridgeline/ })
    .click();
  await next(page);
  await amount(page, 'M').fill('12');
  await amount(page, 'L').fill('3');
  await next(page);
  await ui.locator('.cart-button').click();
  await closed(page);
  const order = ['Classic T-shirt', 'Mint · M × 12, L × 3', 'Front · 28 × 28 cm', 'Left sleeve', '€501.75'];
  assert.deepEqual(await card(page), order);
  assert.equal(await page.locator('.color[aria-pressed=true]').getAttribute('aria-label'), 'Mint');

  await page.locator('#sheet').click();
  const downloads = page.getByRole('dialog').getByRole('link', { name: 'Download original' });
  assert.deepEqual(
    await downloads.evaluateAll((links) =>
      links.map((link) => [link.getAttribute('download'), link.getAttribute('href')]),
    ),
    [
      ['Sun Club.png', '/assets/sun.png'],
      ['Ridgeline.svg', '/assets/ridge.svg'],
    ],
  );
  assert.match(await page.locator('.handoff .paper').innerText(), /15 items.*Left sleeve\s+Screen print · 6 cm/s);
  await page.keyboard.press('Escape');

  await open(page);
  await ui.getByRole('button', { name: 'Close customizer', exact: true }).click();
  await closed(page);
  assert.deepEqual(await card(page), order, 'a look without a change keeps the order');
  await page.locator('#lang').click();
  assert.deepEqual((await card(page)).slice(1, 4), [
    'Mintgroen · M × 12, L × 3',
    'Voorkant · 28 × 28 cm',
    'Linkermouw',
  ]);
  await page.locator('#lang').click();

  await page.locator('.color').first().click();
  await page.locator('.color').last().click();
  assert.deepEqual(await card(page), ['Classic T-shirt', 'Mint · M', 'Front · 28 × 28 cm']);
});

test('closing halfway asks nothing, shows the design on the page and keeps the quantities until it changes there', async (t) => {
  const page = await openSite(t, chromium);
  await open(page);
  const ui = designer(page);
  await ui.getByRole('button', { name: 'Choose Mint', exact: true }).click();
  await ui.getByRole('button', { name: /^20 cm/ }).click();
  await next(page);
  await amount(page, 'M').fill('12');
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await page.locator('.launch').evaluate((button) => button === document.activeElement), true);
  assert.deepEqual(await card(page), ['Classic T-shirt', 'Mint · M', 'Front · 20 × 20 cm']);
  assert.equal(await page.locator('.size[aria-pressed=true]').innerText(), '20 cm');

  await page.locator('.launch').click();
  assert.equal(await amount(page, 'M').inputValue(), '12');
  await page.keyboard.press('Escape');
  await closed(page);
  await page.getByRole('button', { name: 'Ridgeline', exact: true }).click();
  await open(page);
  await ui.getByText('Ridgeline.svg').first().waitFor();
  await next(page);
  assert.equal(await amount(page, 'M').inputValue(), '');
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), []);
});

test('artwork chosen in the window becomes the page’s own, and is there again after a change on the page', async (t) => {
  const page = await openSite(t, chromium);
  await open(page);
  const ui = designer(page);
  await ui.locator('.artwork-choice').first().click();
  await ui
    .getByRole('dialog')
    .getByRole('button', { name: /Good Days/ })
    .click();
  await page.keyboard.press('Escape');
  await closed(page);
  assert.equal(await page.getByRole('button', { name: 'Good Days', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.locator('.size').first().click();
  await open(page);
  await ui.getByText('Good Days.svg').first().waitFor();
  await next(page);
  await ui.locator('#quantity-0-M').waitFor();
});

test('an opening that is closed while it loads leaves the design of the page alone', async (t) => {
  const page = await openSite(t, chromium);
  await open(page);
  await page.keyboard.press('Escape');
  await closed(page);
  await page.getByRole('button', { name: 'Ridgeline', exact: true }).click();
  await page.route(/designer-/, () => {});
  await page.locator('.launch').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await closed(page);
  assert.equal(await page.locator('.model .print img').getAttribute('src'), '/assets/ridge.svg');
});

for (const engine of [chromium, firefox])
  test(`${engine.name()}: Back closes the window, a question of its own first, and the next Back leaves the page`, async (t) => {
    const page = await openSite(t, engine, { width: 390, height: 780 });
    const go = (delta: number) => page.evaluate((by) => history.go(by), delta);
    const held = () => page.waitForFunction(() => history.state?.insigniaDesigner);
    const released = () => page.waitForFunction(() => !history.state?.insigniaDesigner);
    await open(page);
    await held();
    await designer(page).locator('.mobile-color-trigger').click();
    const colors = designer(page).getByRole('dialog');
    await colors.waitFor();
    await go(-1);
    await colors.waitFor({ state: 'detached' });
    assert.equal(await page.locator('dialog').isVisible(), true);
    await held();
    await go(-1);
    await closed(page);
    await released();

    await page.locator('.launch').click();
    await held();
    await designer(page).getByRole('button', { name: 'Close customizer', exact: true }).click();
    await closed(page);
    await released();

    await page.locator('.launch').click();
    await held();
    await page.reload();
    await released();
    await page.goBack();
    await page.waitForURL(/privacy/);
  });

test('the next step works before the photo of a new colour has loaded', async (t) => {
  const page = await openSite(t, chromium, { width: 390, height: 780 });
  await open(page);
  await page.route(/tee-mint/, () => {});
  const ui = designer(page);
  await ui.locator('.mobile-color-trigger').click();
  await ui.getByRole('dialog').getByRole('button', { name: 'Mint' }).click();
  await next(page);
  await amount(page, 'M').waitFor();
});
