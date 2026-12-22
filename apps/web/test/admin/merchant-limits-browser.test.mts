import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { assertFits } from './support/fits.mts';
import { catalog, draft, editName, fixture } from './support/selected-browser.mts';

// Limits that exist by design (spec §15) are said where the merchant meets them.
async function inCurrency(page: Page, currency: string) {
  await page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ json: { ...catalog, currency } }));
}

test('a failed read of the methods keeps the general message and its Retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ status: 503, json: {} }));
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.getByRole('button', { name: 'Retry' }).waitFor();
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
