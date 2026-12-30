import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { required } from './support/fixtures.mts';
import { browserFixture, preferences, routePolaris } from './support/selected-browser.mts';

const notice =
  'You need the Products permission in Shopify to see this. Ask the store owner to give your account that permission.';

const pages = [
  '/admin/products',
  '/admin/products/111/config',
  '/admin/methods',
  '/admin/methods/22222222-2222-4222-8222-222222222222',
  '/admin/settings',
  '/admin/settings/translations',
  '/admin/settings/billing',
];

async function refused(t: TestContext, json: object) {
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
  await page.route('**/api/**', (route) => route.fulfill({ status: 403, json }));
  await page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [], nextCursor: null, timeZone: 'UTC' } }),
  );
  return { page, base: server.base };
}

test('staff without the Products permission read what is missing and who can give it, with nothing to retry', {
  timeout: 60000,
}, async (t) => {
  const { page, base } = await refused(t, { error: 'Read permission required', code: 'READ_PERMISSION_REQUIRED' });
  for (const path of pages) {
    await page.goto(base + path);
    await page.getByText(notice, { exact: true }).waitFor();
    assert.equal(await page.getByText(notice, { exact: true }).count(), 1, path);
    assert.equal(await page.locator('main s-banner, s-page s-banner').count(), 0, path);
    assert.equal(await page.getByRole('button', { name: /^(Retry|Try again|Configure product)$/ }).count(), 0, path);
    await page.getByRole('link', { name: 'Review app permissions', exact: true }).waitFor();
  }
});

test('any other 403, as after a reinstall, never says that the Products permission is missing', {
  timeout: 60000,
}, async (t) => {
  const { page, base } = await refused(t, { error: 'Current tenant installation required' });
  const shown = [
    'Your access could not be verified. Try again to reconnect with Shopify Admin.',
    'Try reloading the page.',
    'Methods could not be loaded.',
    'Methods could not be loaded.',
    'This setting couldn’t be loaded. Reload the page to try again.',
    'Your saved text hasn’t been changed. Try again to load it.',
    'Reopen Insignia from Shopify Admin to verify your access.',
  ];
  for (const [index, path] of pages.entries()) {
    await page.goto(base + path);
    await page.getByText(required(shown[index]), { exact: true }).first().waitFor();
    assert.equal(await page.getByText(notice, { exact: true }).count(), 0, path);
  }
  // Home without its preferences shows one message for the whole page, so only its products are refused here.
  await page.route('**/api/admin/preferences', (route) => route.fulfill({ json: preferences }));
  await page.goto(`${base}/admin/home`);
  await page.locator('s-button').filter({ hasText: 'Retry' }).first().waitFor();
  assert.equal(await page.getByText(notice, { exact: true }).count(), 0);
});
