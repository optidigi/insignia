import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { assertFits } from './support/fits.mts';
import { catalog, draft, editName, fixture } from './support/selected-browser.mts';

// Limits that exist by design (spec §15) are said where the merchant meets them: the store's currency and Market.
const notice = 's-banner[data-unsupported-currency]';
const currencyText =
  'Insignia only works in stores that use US dollars (USD) or euros (EUR). Your store uses GBP, so you can’t set up or sell products with Insignia. If you haven’t sold anything yet, you can change it in Shopify under Settings > General.';

async function inCurrency(page: Page, currency: string) {
  await page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ json: { ...catalog, currency } }));
}

test('the product editor and Methods name the unsupported store currency, without a Retry', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t, { absent: true });
  await inCurrency(f.page, 'GBP');
  for (const path of ['products/111/config', 'methods']) {
    await f.page.goto(`${f.base}/admin/${path}?locale=en`);
    const banner = f.page.locator(notice);
    await banner.waitFor();
    assert.equal(await banner.getAttribute('heading'), 'Your store’s currency isn’t supported', path);
    assert.equal((await banner.innerText()).trim(), currencyText, path);
    assert.equal(await f.page.getByRole('button', { name: 'Retry' }).count(), 0, path);
    assert.equal(await f.page.getByText(/could not be loaded|Try reloading/i).count(), 0, path);
  }
  assert.equal(f.mutations.length, 0);
});

async function listInCurrency(page: Page, currency: string) {
  // Like the server: only an unfiltered page names the currency.
  await page.route('**/api/admin/products?*', (route) => {
    const filtered = new URL(route.request().url()).searchParams.has('configuration');
    return route.fulfill({ json: { products: [], nextCursor: null, ...(filtered ? {} : { shopCurrency: currency }) } });
  });
}

test('Products names the unsupported store currency, also after filtering, and says nothing in a EUR store', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await listInCurrency(f.page, 'GBP');
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const banner = f.page.locator(notice);
  await banner.waitFor();
  assert.equal((await banner.innerText()).trim(), currencyText);
  const filtered = f.page.waitForResponse((response) => response.url().includes('configuration=draft'));
  await f.page
    .locator('s-choice-list[name="products-configuration"]')
    .evaluate((list: HTMLElementTagNameMap['s-choice-list']) => {
      list.values = ['draft'];
      list.dispatchEvent(new Event('change'));
    });
  await filtered;
  await f.page.waitForTimeout(200);
  assert.equal(await banner.count(), 1);
  await f.page.unroute('**/api/admin/products?*');
  await listInCurrency(f.page, 'EUR');
  const read = f.page.waitForResponse((response) => response.url().includes('/api/admin/products?'));
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await read;
  await f.page.waitForTimeout(200);
  assert.equal(await f.page.locator(notice).count(), 0);
});

test('another failed read keeps the general message and its Retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ status: 503, json: {} }));
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.getByRole('button', { name: 'Retry' }).waitFor();
  assert.equal(await f.page.locator(notice).count(), 0);
});

for (const locale of ['de', 'nl'])
  for (const width of [390, 1280])
    test(`the editor, Methods and Products currency notices fit at ${width}px in ${locale}`, {
      timeout: 45000,
    }, async (t) => {
      const f = await fixture(t, { absent: true });
      await f.page.setViewportSize({ width, height: 844 });
      await inCurrency(f.page, 'GBP');
      await listInCurrency(f.page, 'GBP');
      for (const [name, path] of [
        ['editor', 'products/111/config'],
        ['methods', 'methods'],
        ['products', 'products'],
      ] as const) {
        await f.page.goto(`${f.base}/admin/${path}?locale=${locale}`);
        await f.page.locator(notice).waitFor();
        await assertFits(f.page, f.page.locator(notice), `${name}-currency-${locale}-${width}`);
      }
    });

const primaryMarket =
  'Once live, this product can only be bought customized, and only by shoppers in your store’s primary market.';
const euroMarket =
  'Once live, this product can only be bought customized, and only by shoppers in euro-area countries in your store’s primary market.';
const euroDraft = { ...draft, shopCurrency: 'EUR' };

const publishLabel = /^(Publish|Veröffentlichen|Publiceren)$/;
const clickPublish = (page: Page) =>
  page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: publishLabel })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
async function openReview(page: Page) {
  await clickPublish(page);
  const line = page.locator('[data-publish-market]');
  await line.waitFor();
  return line;
}
async function inEuros(page: Page, view: () => { config: object | null }) {
  await inCurrency(page, 'EUR');
  await page.route('**/api/admin/products/111/config', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const read = view();
    return route.fulfill({ json: { ...read, config: { ...read.config, currentShopCurrency: 'EUR' } } });
  });
}

test('the first publish says who can buy the product; replacing a live setup does not repeat it', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  assert.equal((await (await openReview(f.page)).innerText()).trim(), primaryMarket);
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(f.mutations.filter(({ body }) => JSON.parse(body).action === 'publish').length, 1);
  await editName(f.page, 'Left chest');
  await clickPublish(f.page);
  await modal.getByText('Replace the live setup with this one?', { exact: false }).waitFor();
  assert.equal(await f.page.locator('[data-publish-market]').count(), 0);
});

test('a euro store is told about the euro area too', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { initialDraft: euroDraft });
  await inEuros(f.page, f.view);
  await f.open();
  assert.equal((await (await openReview(f.page)).innerText()).trim(), euroMarket);
});

for (const locale of ['de', 'nl'])
  for (const width of [390, 1280])
    test(`the publish review fits at ${width}px in ${locale}`, { timeout: 30000 }, async (t) => {
      const f = await fixture(t, { initialDraft: euroDraft });
      await f.page.setViewportSize({ width, height: 844 });
      await inEuros(f.page, f.view);
      await f.open(locale);
      const line = await openReview(f.page);
      await f.page.waitForTimeout(400); // the dialog's opening animation
      await assertFits(f.page, line, `publish-${locale}-${width}`);
    });
