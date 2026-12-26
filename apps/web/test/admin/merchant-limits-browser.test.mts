import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { editName, fixture } from './support/selected-browser.mts';

// Limits that exist by design (spec §15) are said where the merchant meets them.
test('a failed read of the methods keeps the general message and its Retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ status: 503, json: {} }));
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.getByRole('button', { name: 'Retry' }).waitFor();
});

const storeCurrency =
  'Prices are in your store currency. Shoppers who pay in another currency see them converted at Shopify’s rate.';

const clickPublish = (page: Page) =>
  page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());

test('the first publish says that the product now has to be customized; replacing a live setup does not repeat it', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await clickPublish(f.page);
  await f.page
    .locator('.placement-notice')
    .getByText('Published. Customers now have to customize this product to buy it.', { exact: true })
    .waitFor();
  assert.equal(f.mutations.filter(({ body }) => JSON.parse(body).action === 'publish').length, 1);
  await editName(f.page, 'Left chest');
  await clickPublish(f.page);
  await f.page.locator('.placement-notice').getByText('Published. This setup is now live.', { exact: true }).waitFor();
  assert.equal(await f.page.locator('s-modal').filter({ hasText: 'Publish customization?' }).count(), 0);
});

test('where a product’s prices are entered, their currency and its conversion are said once', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.page.getByText(storeCurrency, { exact: true }).waitFor();
  assert.equal(await f.page.getByText(storeCurrency, { exact: true }).count(), 1);
});
