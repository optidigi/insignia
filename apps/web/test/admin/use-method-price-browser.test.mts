import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { MerchantDraft } from '@insignia/contracts';
import type { Page } from 'playwright';
import { required } from './support/fixtures.mts';
import { catalog, draft, fixture, hostSave, methodId } from './support/selected-browser.mts';

const key = (size: string) => JSON.stringify(['chest', size]);
const own = (value: string) => ({ source: 'product' as const, value });
const follows = { source: 'catalog', value: '3.50' };

/** The product's own price for the whole method. The method costs 3.50. */
function ownPrice(price: string): MerchantDraft {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  required(setup.product.methods[0]).amount = price;
  required(setup.methodBindings[methodId]).prices = { default: own(price), [key('small')]: own(price) };
  return value;
}
/** A price per size: Small follows the method, Large has its own. */
function ownSizePrice(): MerchantDraft {
  const value = structuredClone(draft);
  const setup = required(value.selectedSetup);
  Object.assign(required(setup.product.methods[0]), { pricing: 'product', amount: '' });
  const placement = required(required(setup.product.views[0]).placements[0]);
  placement.sizes = [
    { id: 'small', name: 'Small', widthPercent: '50', prices: { [methodId]: '3.50' } },
    { id: 'large', name: 'Large', widthPercent: '80', prices: { [methodId]: '8.00' } },
  ];
  // The product's old single price is still there; it must not come back.
  required(setup.methodBindings[methodId]).prices = {
    default: own('9.00'),
    [key('small')]: { source: 'catalog', value: '3.50' },
    [key('large')]: own('8.00'),
  };
  return value;
}
const rows = (page: Page) => page.locator('.pm-manager__method-price');
const price = (page: Page) => page.getByRole('textbox', { name: 'Price per placement', exact: true });
/** An empty field follows the price of the method. */
const use = (page: Page) => price(page).fill('');
const shown = (page: Page, amount: string) =>
  page.locator('.placement-method-price').getByText(amount, { exact: true }).waitFor();
async function openPrice(page: Page) {
  await page.getByRole('button', { name: 'Edit Printing price', exact: true }).click();
  await price(page).waitFor();
}
async function close(page: Page, name: 'Done' | 'Cancel') {
  await page.locator('s-modal').getByRole('button', { name, exact: true }).click();
  await page.locator('.pm-manager').waitFor({ state: 'detached' });
}
async function save(f: Awaited<ReturnType<typeof fixture>>) {
  const response = f.page.waitForResponse((answer) => answer.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await response).status(), 200);
  return required(f.read().selectedSetup);
}

function publishing(page: Page) {
  const button = page.locator('s-page > s-button[slot="primary-action"]');
  const status = (text: string) => page.locator('.placement-panel-heading').getByText(text, { exact: true }).waitFor();
  return {
    async publish() {
      await button.evaluate((element: HTMLElement) => element.click());
      await status('Published');
      assert.equal(await button.getAttribute('disabled'), '');
    },
    async changed() {
      await page.locator('s-page > s-button[slot="primary-action"]:not([disabled])').waitFor({ state: 'attached' });
      await status('Draft changes');
    },
  };
}

test('an own price goes back to following the method: Done, Undo, Redo, Discard and Save', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t, { initialDraft: ownPrice('9.00') });
  const { page } = f;
  await f.open();
  await openPrice(page);
  assert.equal(await price(page).inputValue(), '9.00');
  await page.getByText('Leave empty to use the method price ($3.50).', { exact: true }).waitFor();
  await use(page);
  await close(page, 'Cancel');
  await shown(page, '$9.00');

  await openPrice(page);
  await use(page);
  await close(page, 'Done');
  await shown(page, '$3.50');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await shown(page, '$9.00');
  await openPrice(page);
  assert.equal(await price(page).inputValue(), '9.00', 'Undo brings the own price back, not only its number');
  await close(page, 'Cancel');
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await shown(page, '$3.50');
  await openPrice(page);
  assert.equal(await price(page).inputValue(), '');
  await close(page, 'Cancel');

  await page.locator('ui-save-bar button:not([variant="primary"])').evaluate((button: HTMLElement) => button.click());
  await page.locator('s-modal#discard-product-changes').getByRole('button', { name: 'Discard', exact: true }).click();
  await shown(page, '$9.00');
  await openPrice(page);
  await use(page);
  await close(page, 'Done');
  const saved = await save(f);
  assert.equal(saved.product.methods[0]?.amount, '3.50');
  assert.deepEqual(saved.methodBindings[methodId]?.prices, { default: follows, [key('small')]: follows });
});

test('an own price with the method’s number can be saved as following; a typed price is the product’s own again', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t, { initialDraft: ownPrice('3.50') });
  const { page } = f;
  await f.open();
  await openPrice(page);
  await use(page);
  await close(page, 'Done');
  assert.deepEqual((await save(f)).methodBindings[methodId]?.prices.default, follows);

  await openPrice(page);
  assert.equal(await price(page).inputValue(), '');
  await price(page).fill('5');
  await use(page);
  // The exact method price, typed, is a price of the product's own.
  await price(page).fill('4');
  await price(page).fill('3.50');
  await close(page, 'Done');
  assert.deepEqual((await save(f)).methodBindings[methodId]?.prices.default, own('3.50'));
});

test('at the same amount, whether a price follows the method still needs a publish, both ways', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t, { initialDraft: ownPrice('3.50') });
  const { page } = f;
  await f.open();
  const { publish, changed } = publishing(page);
  const change = async (edit: () => Promise<void>) => {
    await openPrice(page);
    await edit();
    await close(page, 'Done');
    await save(f);
    await changed();
    await publish();
  };
  const live = () => f.view().config?.publishedSetup?.methodBindings[methodId]?.prices.default;
  await publish();
  await change(() => use(page));
  assert.deepEqual(live(), follows);
  await change(async () => {
    await price(page).fill('4');
    await price(page).fill('3.50');
  });
  assert.deepEqual(live(), own('3.50'));
});

async function adoptEuro(t: TestContext) {
  const f = await fixture(t, { initialDraft: ownPrice('3.50') });
  const { page } = f;
  const { publish, changed } = publishing(page);
  await f.open();
  await publish();
  await page.route('**/api/admin/methods?view=catalog', (route) =>
    route.fulfill({ json: { ...catalog, currency: 'EUR' } }),
  );
  await page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const view = f.view();
    required(view.config).currentShopCurrency = 'EUR';
    return route.fulfill({ json: view });
  });
  await f.open();
  await page.getByRole('button', { name: 'Review prices in the shop currency', exact: true }).click();
  await changed();
  const read = page.waitForResponse(
    (answer) => answer.url().endsWith('/config') && answer.request().method() === 'GET',
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await read).finished();
  await page.waitForTimeout(300);
  return { f, page, publish };
}

test('an adopted shop currency needs a publish, also when no amount changes and after a status check', {
  timeout: 45000,
}, async (t) => {
  const { f, publish } = await adoptEuro(t);
  await publish();
  assert.equal(f.read().shopCurrency, 'EUR');
});

test('a save after a status check keeps the adopted shop currency', { timeout: 45000 }, async (t) => {
  const { f, page } = await adoptEuro(t);
  await openPrice(page);
  await price(page).fill('4');
  await close(page, 'Done');
  assert.equal((await save(f)).product.methods[0]?.amount, '4.00');
  assert.equal(f.read().shopCurrency, 'EUR');
});

test('with a price per size, only the size with its own price has a way back', { timeout: 45000 }, async (t) => {
  const f = await fixture(t, { initialDraft: ownSizePrice() });
  const { page } = f;
  await f.open();
  await page.getByRole('button', { name: 'Manage methods', exact: true }).click();
  await page.locator('[data-method-price-trigger]').click();
  assert.equal(await rows(page).count(), 1);
  await page.getByRole('button', { name: 'Use method price ($3.50) for Large', exact: true }).click();
  await rows(page).waitFor({ state: 'detached' });
  await close(page, 'Done');
  assert.deepEqual((await save(f)).methodBindings[methodId]?.prices, {
    default: follows,
    [key('small')]: follows,
    [key('large')]: follows,
  });
});

for (const way of ['the list', 'the window'])
  test(`turning a method on in ${way} takes the one price that is shown, not an old own price`, {
    timeout: 45000,
  }, async (t) => {
    const value = structuredClone(draft);
    const setup = required(value.selectedSetup);
    required(required(setup.product.views[0]).placements[0]).methodIds = [];
    const old = { default: follows, [key('small')]: own('8.00') };
    Object.assign(required(setup.methodBindings[methodId]), { prices: old });
    const f = await fixture(t, { initialDraft: value });
    const { page } = f;
    await f.open();
    const printing = page.locator('.placement-method').getByRole('checkbox', { name: 'Printing', exact: true });
    if (way === 'the list') await printing.click();
    else {
      await page.getByRole('button', { name: 'Manage methods', exact: true }).click();
      await page.locator('.pm-manager').getByRole('checkbox', { name: 'Printing', exact: true }).click();
      await close(page, 'Done');
    }
    await openPrice(page);
    assert.equal(await price(page).inputValue(), '', 'it follows the method');
    await close(page, 'Cancel');
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.click();
    assert.equal(await printing.isChecked(), false);
    await page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    const saved = await save(f);
    assert.deepEqual(saved.methodBindings[methodId]?.prices, { default: follows, [key('small')]: follows });
  });

for (const [name, method] of [
  ['is in another currency', { currency: 'EUR' }],
  ['does not exist', { configuration: { pricing: 'product', amount: '' } }],
] as const)
  test(`no way back when the method’s price ${name}`, { timeout: 30000 }, async (t: TestContext) => {
    const f = await fixture(t, { initialDraft: ownPrice('9.00') });
    const [record] = catalog.methods;
    const methods = [
      {
        ...record,
        ...method,
        configuration: { ...record?.configuration, ...('configuration' in method ? method.configuration : {}) },
      },
    ];
    await f.page.route('**/api/admin/methods*', (route) => route.fulfill({ json: { ...catalog, methods } }));
    await f.open();
    await openPrice(f.page);
    await f.page.locator('s-modal s-button[slot="primary-action"]:not([disabled])').waitFor();
    assert.equal(await price(f.page).inputValue(), '9.00');
    assert.equal(await f.page.getByText(/Leave empty to use the method price/).count(), 0);
  });

for (const locale of ['de', 'fr'])
  test(`the method price fits at 320px in ${locale}`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, { initialDraft: ownPrice('9.00') });
    await f.page.setViewportSize({ width: 320, height: 844 });
    await f.open(locale);
    // On a phone the settings start closed.
    await f.page
      .locator('.placement-method-price s-button')
      .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
    const field = f.page.locator('s-modal').getByRole('textbox');
    await field.waitFor();
    await f.page.waitForTimeout(400); // the dialog's opening animation
    const width = await f.page
      .locator('.pm-manager')
      .evaluate((element) => [element.scrollWidth - element.clientWidth, document.documentElement.scrollWidth]);
    assert.deepEqual(width, [0, 320]);
  });
