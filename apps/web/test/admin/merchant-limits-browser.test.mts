import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator, Page } from 'playwright';
import { assertFits } from './support/fits.mts';
import { editName, fixture } from './support/selected-browser.mts';

// Limits that exist by design (spec §15) are said where the merchant meets them.
test('a failed read of the methods keeps the general message and its Retry', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.route(/\/api\/admin\/methods(\?.*)?$/, (route) => route.fulfill({ status: 503, json: {} }));
  await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
  await f.page.getByRole('button', { name: 'Retry' }).waitFor();
});

const customizedOnly = [
  'This product can only be bought customized.',
  'It’s unavailable for a moment while publishing.',
];
const storeCurrency =
  'Prices are in your store currency. Shoppers who pay in another currency see them converted at Shopify’s rate.';

const publishLabel = /^(Publish|Veröffentlichen|Publiceren)$/;
const clickPublish = (page: Page) =>
  page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: publishLabel })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
const lines = async (list: Locator) => (await list.locator('s-list-item').allInnerTexts()).map((line) => line.trim());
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
  assert.deepEqual(await lines(await openReview(f.page)), [...customizedOnly, 'Companies (B2B) can’t buy it yet.']);
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(f.mutations.filter(({ body }) => JSON.parse(body).action === 'publish').length, 1);
  await editName(f.page, 'Left chest');
  await clickPublish(f.page);
  await modal.getByText('This replaces the live setup.', { exact: true }).waitFor();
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
  assert.deepEqual(await lines(await openReview(f.page)), [
    ...customizedOnly,
    'Companies (B2B) with volume prices or quantity rules can’t buy it.',
    'Approve company draft orders quickly: artwork may be deleted after 3 days.',
  ]);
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
