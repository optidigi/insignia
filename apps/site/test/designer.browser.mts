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
/** Hidden isn't enough: the page takes the design over just after that, when it also drops the class. */
const closed = (page: Page) => page.locator('dialog:not([open], .designer, .sheet)').waitFor({ state: 'attached' });
/** With the button: the Designer takes Escape only from the frame after it opened or closed a dialog of its own. */
async function close(page: Page) {
  await designer(page).getByRole('button', { name: 'Close customizer', exact: true }).click();
  await closed(page);
}
/** Adds to the cart, and waits until the page takes presses again after a possible double one. */
async function addToCart(page: Page) {
  await designer(page).locator('.cart-button').click();
  await closed(page);
  await page.waitForTimeout(600);
}
const next = (page: Page) => designer(page).locator('.panel-footer .primary-button').click();
async function open(page: Page) {
  await page.locator('#demo .launch').click();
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
  await addToCart(page);
  const order = ['Classic T-shirt', 'Mint · M × 12, L × 3', 'Front · 28 × 28 cm', 'Left sleeve', '€501.75'];
  assert.deepEqual(await card(page), order);
  assert.equal(await page.locator('.color[aria-pressed=true]').getAttribute('aria-label'), 'Mint');

  await page.locator('#sheet').click();
  const downloads = page.getByRole('dialog').getByRole('link', { name: 'Download original' });
  await downloads.last().waitFor();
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
  await close(page);
  assert.deepEqual(await card(page), order, 'a look without a change keeps the order');
  await page.locator('#lang').click();
  assert.deepEqual((await card(page)).slice(1, 4), [
    'Mintgroen · M × 12, L × 3',
    'Voorkant · 28 × 28 cm',
    'Linkermouw',
  ]);
  await page.locator('#lang').click();

  await page.locator('.size[aria-pressed=true]').click();
  assert.deepEqual(await card(page), order, 'pressing the size it has keeps the order');
  await page.locator('.color').first().click();
  await page.locator('.color').last().click();
  assert.deepEqual(await card(page), ['Classic T-shirt', 'Mint · M', 'Front · 28 × 28 cm']);
});

/** 90 × 60 pixels, too few for any size here. */
const small = {
  name: 'small.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAFoAAAA8CAAAAADDbvKZAAAAL0lEQVR42u3MQREAAAwCIEvav4op9tlBANIzUavVarVarVar1Wq1Wq1Wq9Xqb/UAypABYkM2zbkAAAAASUVORK5CYII=',
    'base64',
  ),
};
async function addSleeve(page: Page) {
  const dialog = designer(page).getByRole('dialog');
  await designer(page).getByRole('button', { name: 'Add artwork', exact: true }).click();
  await dialog.getByRole('button', { name: /^Left sleeve/ }).click();
  return dialog;
}
async function orderTwo(page: Page) {
  await next(page);
  await designer(page).locator('#quantity-0-M').fill('2');
  await next(page);
  await addToCart(page);
  assert.match(await page.locator('.mini').innerText(), /M × 2/);
}

test('the order warns about its own artwork, each at its own size, and not about artwork that is not in it', async (t) => {
  const page = await openSite(t, chromium);
  const warning = page.locator('.receipt .warning');
  await page.locator('input[type=file]').setInputFiles(small);
  await warning.waitFor();
  await open(page);
  const dialog = await addSleeve(page);
  await dialog.getByRole('button', { name: /Ridgeline/ }).click();
  await designer(page).locator('.print-card-heading', { hasText: 'Centre front' }).click();
  await designer(page).locator('.print-card.active').getByRole('button', { name: 'Remove artwork' }).click();
  await orderTwo(page);
  assert.equal(await warning.count(), 0);
  await page.locator('#sheet').click();
  await page.locator('.handoff').waitFor();
  assert.equal(await page.locator('.handoff .warning').count(), 0);
  await page.keyboard.press('Escape');
  await closed(page);

  await page.getByRole('button', { name: 'Sun Club', exact: true }).click();
  await open(page);
  await (await addSleeve(page)).locator('input[type=file]').setInputFiles(small);
  await designer(page).locator('.print-card', { hasText: 'small.png' }).waitFor();
  await orderTwo(page);
  await warning.waitFor();
  await page.locator('#sheet').click();
  assert.match(
    await page.locator('.handoff .warning').innerText(),
    /^Left sleeve: Low resolution\. For a sharp print, use at least \d+ × \d+ px\.$/,
  );
});

test('artwork that was chosen but is not in the order does not fly to it', async (t) => {
  const page = await openSite(t, chromium);
  await open(page);
  await designer(page).locator('.artwork-choice').first().click();
  await designer(page)
    .getByRole('dialog')
    .getByRole('button', { name: /Ridgeline/ })
    .click();
  await (await addSleeve(page)).getByRole('button', { name: /Good Days/ }).click();
  await designer(page).locator('.print-card-heading', { hasText: 'Centre front' }).click();
  await designer(page).locator('.print-card.active').getByRole('button', { name: 'Remove artwork' }).click();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    const { animate } = Element.prototype;
    Element.prototype.animate = function (...how) {
      document.body.dataset.flights = `${document.body.dataset.flights ?? ''}${this.closest('.mini') ? 'order' : 'shirt'} `;
      return animate.apply(this, how);
    };
  });
  await orderTwo(page);
  assert.equal(await page.locator('body').getAttribute('data-flights'), 'shirt ');
  assert.equal(await page.locator('.mini .print img').getAttribute('src'), '/assets/flower.svg');
});

test('before an order the files show the design of the page', async (t) => {
  const page = await openSite(t, chromium);
  await page.locator('#sheet').click();
  await page.locator('.handoff').waitFor();
  assert.deepEqual(await page.locator('.handoff dt').allInnerTexts(), [
    'Position',
    'Method',
    'Decoration size',
    'Artwork size',
  ]);
});

test('the second press of a double press on Add to cart does nothing on the page', async (t) => {
  const page = await openSite(t, chromium, { width: 390, height: 780 });
  await open(page);
  await next(page);
  await designer(page).locator('#quantity-0-M').fill('2');
  await next(page);
  const button = await designer(page).locator('.cart-button').boundingBox();
  assert.ok(button);
  const [x, y] = [button.x + button.width / 2, button.y + button.height / 2];
  await page.mouse.click(x, y);
  await closed(page);
  await page.mouse.click(x, y);
  await page.waitForTimeout(600);
  assert.equal(await page.locator('dialog').isVisible(), false);
  assert.match(await page.locator('.mini').innerText(), /M × 2/);
  await open(page);
});

test('a look without a change keeps “Drag me”', async (t) => {
  const page = await openSite(t, chromium);
  await open(page);
  await close(page);
  assert.equal(await page.locator('.cursor').isVisible(), true);
  await open(page);
  await designer(page).getByRole('button', { name: 'Choose Mint', exact: true }).click();
  await close(page);
  assert.equal(await page.locator('.cursor').count(), 0);
});

test('an upload on the page that finishes while the window is open is what the window shows', async (t) => {
  const page = await openSite(t, chromium);
  await holdUploads(page);
  await page.locator('input[type=file]').setInputFiles(small);
  await open(page);
  await page.evaluate(() => dispatchEvent(new Event('finish-upload')));
  await designer(page).getByText('small.png').first().waitFor();
  await close(page);
  assert.match((await page.locator('.model .print img').getAttribute('src')) ?? '', /^data:image\/png/);
});

/** Uploads wait until the test lets them finish. */
const holdUploads = (page: Page) =>
  page.evaluate(() => {
    const { decode } = HTMLImageElement.prototype;
    HTMLImageElement.prototype.decode = async function () {
      await new Promise<void>((resolve) => addEventListener('finish-upload', () => resolve(), { once: true }));
      return decode.call(this);
    };
  });
for (const way of ['requestClose', 'close'] as const)
  test(`a system Back (${way}) during an upload asks first, and page and window keep the same artwork`, async (t) => {
    const page = await openSite(t, chromium, { width: 390, height: 780 });
    await holdUploads(page);
    const back = () => page.locator('dialog').evaluate((dialog: HTMLDialogElement, name) => dialog[name](), way);
    await open(page);
    const ui = designer(page);
    await ui.locator('.artwork-choice').first().click();
    await ui.getByRole('dialog').locator('input[type=file]').setInputFiles(small);
    await ui.getByRole('dialog').getByRole('button', { name: 'Cancel upload' }).waitFor();
    await back();
    await ui.getByRole('dialog').getByRole('button', { name: 'Keep uploading' }).click();
    await page.evaluate(() => dispatchEvent(new Event('finish-upload')));
    await ui.getByRole('dialog').waitFor({ state: 'detached' });
    await ui.getByText('small.png').first().waitFor();
    await back();
    await closed(page);
    assert.match((await page.locator('.model .print img').getAttribute('src')) ?? '', /^data:image\/png/);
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
  assert.equal(await page.locator('#demo .launch').evaluate((button) => button === document.activeElement), true);
  assert.deepEqual(await card(page), ['Classic T-shirt', 'Mint · M', 'Front · 20 × 20 cm']);
  assert.equal(await page.locator('.size[aria-pressed=true]').innerText(), '20 cm');

  await page.locator('#demo .launch').click();
  assert.equal(await amount(page, 'M').inputValue(), '12');
  await close(page);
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
  await close(page);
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
  await close(page);
  await page.getByRole('button', { name: 'Ridgeline', exact: true }).click();
  await page.route(/designer-/, () => {});
  await page.locator('#demo .launch').click();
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

    await page.locator('#demo .launch').click();
    await held();
    await close(page);
    await released();
    // Forward to the entry that the browser keeps: it steps back by itself, and only once.
    await go(1);
    await page.waitForTimeout(700);
    await released();
    assert.equal(new URL(page.url()).pathname, '/');

    await page.locator('#demo .launch').click();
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
