import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { assertFits } from './support/fits.mts';
import { editName, fixture } from './support/selected-browser.mts';

// Limits that exist by design (spec §15) are said where the merchant meets them.
test('a failed read of the methods keeps the general message and its Retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ status: 503, json: {} }));
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.getByRole('button', { name: 'Retry' }).waitFor();
});

const customizedOnly =
  'Once live, this product can only be bought customized. Customers who buy for a company (Shopify B2B) can’t customize or buy it yet.';
const companyPrices =
  'Once live, this product can only be bought customized. A company (Shopify B2B) with volume prices or a quantity rule for this product can’t customize or buy it. Approve company orders submitted as drafts quickly: the artwork may be deleted 3 days after it was added to the cart.';
const storeCurrency =
  'Prices are in your store currency. Shoppers who pay in another currency see them converted at Shopify’s rate.';

const publishLabel = /^(Publish|Veröffentlichen|Publiceren)$/;
const clickPublish = (page: Page) =>
  page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: publishLabel })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
async function openReview(page: Page) {
  await clickPublish(page);
  const line = page.locator('[data-publish-limit]');
  await line.waitFor();
  return line;
}

test('the first publish says the product is only sold customized; replacing a live setup does not repeat it', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  assert.equal((await (await openReview(f.page)).innerText()).trim(), customizedOnly);
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  assert.equal(
    (await modal.locator('[data-unavailable-meanwhile]').innerText()).trim(),
    'While Insignia makes the change, the product is unavailable in your store for a moment.',
  );
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(f.mutations.filter(({ body }) => JSON.parse(body).action === 'publish').length, 1);
  await editName(f.page, 'Left chest');
  await clickPublish(f.page);
  await modal.getByText('Replace the live setup with this one?', { exact: false }).waitFor();
  assert.equal(await f.page.locator('[data-publish-limit], [data-unavailable-meanwhile]').count(), 0);
});

test('once checkout sells at company prices, the first publish names only the companies that stay out', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  // No listed release profile allows it yet, so the page's own property is changed.
  await f.page.route(`${f.base}/admin/products/111/config?*`, async (route) => {
    const response = await route.fetch();
    const html = await response.text();
    assert.match(html, /companyPrices&quot;:\[0,false\]/);
    await route.fulfill({
      response,
      body: html.replace('companyPrices&quot;:[0,false]', 'companyPrices&quot;:[0,true]'),
    });
  });
  await f.open();
  assert.equal((await (await openReview(f.page)).innerText()).trim(), companyPrices);
});

test('where a product’s prices are entered, their currency and its conversion are said once', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.page.getByText(storeCurrency, { exact: true }).waitFor();
  assert.equal(await f.page.getByText(storeCurrency, { exact: true }).count(), 1);
});

for (const locale of ['de', 'nl'])
  for (const width of [390, 1280])
    test(`the publish review fits at ${width}px in ${locale}`, { timeout: 30000 }, async (t) => {
      const f = await fixture(t);
      await f.page.setViewportSize({ width, height: 844 });
      await f.open(locale);
      const line = await openReview(f.page);
      await f.page.waitForTimeout(400); // the dialog's opening animation
      await assertFits(f.page, line, `publish-${locale}-${width}`);
    });
