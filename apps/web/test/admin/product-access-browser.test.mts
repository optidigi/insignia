import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserFixture, routePolaris } from './support/selected-browser.mts';

const notice =
  'You need the Products permission in Shopify to see this. Ask the store owner to give your account that permission.';

test('staff without the Products permission read what is missing and who can give it, with nothing to retry', {
  timeout: 60000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-product-access' };
  });
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (route) =>
    route.fulfill({ body: '', contentType: 'text/javascript' }),
  );
  await page.route('https://cdn.shopify.com/static/fonts/**', (route) => route.fulfill({ body: '' }));
  await page.route('**/api/**', (route) => route.fulfill({ status: 403, json: { error: 'Read permission required' } }));
  for (const path of [
    '/admin/products',
    '/admin/products/111/config',
    '/admin/methods',
    '/admin/methods/22222222-2222-4222-8222-222222222222',
    '/admin/settings',
    '/admin/settings/translations',
    '/admin/settings/billing',
  ]) {
    await page.goto(server.base + path);
    await page.getByText(notice, { exact: true }).waitFor();
    assert.equal(await page.getByText(notice, { exact: true }).count(), 1, path);
    assert.equal(await page.locator('main s-banner, s-page s-banner').count(), 0, path);
    assert.equal(await page.getByRole('button', { name: /^(Retry|Try again|Configure product)$/ }).count(), 0, path);
    await page.getByRole('link', { name: 'Review app permissions', exact: true }).waitFor();
  }
});
