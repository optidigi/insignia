import assert from 'node:assert/strict';
import { test } from 'node:test';
import { required } from './support/fixtures.mts';
import { browserFixture, draft, routePolaris, selectedConfigView } from './support/selected-browser.mts';

const host = Buffer.from('admin.shopify.com/store/synthetic').toString('base64');
const context = new URLSearchParams({ host, shop: 'synthetic.myshopify.com', embedded: '1', locale: 'en' });

test('admin paths without a page redirect to their owner or render not-found inside the app chrome', {
  timeout: 30000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  // Bearer, signature and return-target parameters stay behind; only the bounded host hints move on.
  const secrets =
    'id_token=synthetic-must-not-forward&hmac=h&session=s&timestamp=1&charge_id=1&returnTo=%2F%2Fevil.com&returnUrl=https%3A%2F%2Fevil.com';
  for (const [path, destination] of [
    ['/', '/admin/home'],
    ['/admin', '/admin/home'],
    ['/admin/', '/admin/home'],
    ['/admin/billing', '/admin/settings/billing'],
    ['/admin/privacy', '/admin/settings/privacy'],
    ['/admin/settings/methods', '/admin/methods'],
    ['/admin/products/111', '/admin/products/111/config'],
  ]) {
    for (const [search, location] of [
      [`${context}&${secrets}`, `${destination}?${context}`],
      [`shop=evil.com&host=%0D%0AX&embedded=2&locale=..%2F..&${secrets}`, destination],
    ]) {
      const response = await fetch(`${server.base}${path}?${search}`, { redirect: 'manual' });
      assert.equal(response.status, 302, path);
      assert.equal(response.headers.get('location'), location, path);
      assert.equal(response.headers.get('cache-control'), 'private, no-store', path);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer', path);
    }
  }
  // Hostile or invalid paths never become redirects, so no Location can point off the app.
  for (const path of [
    '/admin//evil.com',
    '/admin/%2F%2Fevil.com',
    '/admin/products/%2F%2Fevil.com',
    '/admin/products/111%2F..%2F..%2Fevil',
    '/admin/products/not-a-product/config',
  ]) {
    const response = await fetch(`${server.base}${path}?${context}`, { redirect: 'manual' });
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('location'), null, path);
  }

  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-not-found-token' };
  });
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (route) =>
    route.fulfill({ body: '', contentType: 'text/javascript' }),
  );
  await page.route('https://cdn.shopify.com/static/fonts/**', (route) => route.fulfill({ body: '' }));
  await page.route('**/api/**', (route) => route.fulfill({ status: 403, json: { error: 'forbidden' } }));
  for (const path of ['/admin/missing/page', '/admin/products/not-a-product', '/admin/orders/not-an-order']) {
    const response = required(await page.goto(`${server.base}${path}?${context}`));
    assert.equal(response.status(), 404, path);
    assert.equal(response.headers()['cache-control'], 'private, no-store');
    assert.equal(await page.locator('body > s-app-nav s-link[rel="home"]').getAttribute('href'), '/admin/home');
    assert.equal(await page.locator('[data-admin-not-found-page]').getAttribute('heading'), 'Page not found');
    await page.getByText('There’s no page at this address. Check the link and try again.').waitFor();
  }

  // Keyboard users reach the single recovery action, which keeps the embedded host hints.
  const home = page.locator('[data-admin-not-found-home]');
  for (let presses = 0; presses < 10; presses++) {
    await page.keyboard.press('Tab');
    if (await home.evaluate((element) => element.matches(':focus-within') || document.activeElement === element)) break;
  }
  assert.ok(await home.evaluate((element) => element.matches(':focus-within') || document.activeElement === element));
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.pathname === '/admin/home');
  const reached = new URL(page.url());
  assert.equal(reached.searchParams.get('shop'), 'synthetic.myshopify.com');
  assert.equal(reached.searchParams.get('host'), host);
  assert.equal(reached.searchParams.get('embedded'), '1');
});

test('a numeric product id the shop does not have shows not-found; other load failures stay retryable', {
  timeout: 30000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-not-found-token' };
  });
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (route) =>
    route.fulfill({ body: '', contentType: 'text/javascript' }),
  );
  await page.route('https://cdn.shopify.com/static/fonts/**', (route) => route.fulfill({ body: '' }));
  let status = 503;
  await page.route('**/api/admin/products/123456/config', (route) =>
    route.fulfill({ status, json: { error: status === 404 ? 'Product not found' : 'Admin service unavailable' } }),
  );
  const unavailable = page.locator('s-page[heading="Product could not be loaded"]');
  const notFound = page.locator('[data-admin-not-found-page]');
  const retry = page.getByRole('button', { name: 'Retry', exact: true });

  // A failure that may pass keeps Retry; the same Retry then reports Shopify's answer that there is no product.
  await page.goto(`${server.base}/admin/products/123456/config?${context}`);
  await unavailable.waitFor();
  assert.equal(await notFound.count(), 0);
  status = 404;
  await retry.click();
  await notFound.waitFor();

  for (const path of ['/admin/products/123456', '/admin/products/123456/config']) {
    await page.goto(`${server.base}${path}?${context}`);
    await notFound.waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
    assert.equal(await notFound.getAttribute('heading'), 'Page not found', path);
    await page.getByText('There’s no page at this address. Check the link and try again.').waitFor();
    assert.equal(await retry.count(), 0, path);
    assert.equal(await unavailable.count(), 0, path);
  }
  await page.locator('[data-admin-not-found-home]').click();
  await page.waitForURL((url) => url.pathname === '/admin/home');
  assert.equal(new URL(page.url()).searchParams.get('host'), host);

  // Only the product read says the product is missing; a later 404 is an ordinary load failure.
  await page.route('**/api/admin/products/111/config', (route) =>
    route.fulfill({ json: selectedConfigView(draft, '1', true, 'DRAFT', null) }),
  );
  await page.route('**/api/admin/methods?view=catalog', (route) =>
    route.fulfill({ status: 404, json: { error: 'Method not found' } }),
  );
  await page.goto(`${server.base}/admin/products/111/config?${context}`);
  await unavailable.waitFor();
  assert.equal(await notFound.count(), 0);
  await retry.waitFor();
});
