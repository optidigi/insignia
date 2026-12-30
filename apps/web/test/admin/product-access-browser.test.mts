import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { required } from './support/fixtures.mts';
import { browserFixture, preferences, routePolaris } from './support/selected-browser.mts';

const notice =
  'You need the Products permission in Shopify to see this. Ask the store owner to give your account that permission.';
const ordersNotice =
  'You need the Orders permission in Shopify to see this. Ask the store owner to give your account that permission.';
const noProducts = { error: 'Read permission required', code: 'READ_PERMISSION_REQUIRED' };
const noOrders = { code: 'ORDERS_PERMISSION_REQUIRED', message: 'Purchase request requires review', requestId: 'r' };

const pages = [
  '/admin/products',
  '/admin/products/111/config',
  '/admin/methods',
  '/admin/methods/22222222-2222-4222-8222-222222222222',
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
  const { page, base } = await refused(t, noProducts);
  for (const path of pages) {
    await page.goto(base + path);
    await page.getByText(notice, { exact: true }).waitFor();
    assert.equal(await page.getByText(notice, { exact: true }).count(), 1, path);
    assert.equal(await page.locator('main s-banner, s-page s-banner').count(), 0, path);
    assert.equal(await page.getByRole('button', { name: /^(Retry|Try again|Configure product)$/ }).count(), 0, path);
    assert.equal(await page.locator('[href*="/admin/settings/permissions"]').count(), 0, path);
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

test('Settings without the Products permission keeps only the personal language and Help; another 403 keeps all', {
  timeout: 60000,
}, async (t) => {
  const { page, base } = await refused(t, noProducts);
  await page.goto(`${base}/admin/settings`);
  await page.locator('s-link[href="/admin/settings/billing"], s-clickable[href="/admin/settings/billing"]').waitFor({
    state: 'detached',
  });
  assert.deepEqual(
    await page
      .locator('s-page > s-section')
      .evaluateAll((all) => all.map((section) => section.getAttribute('heading'))),
    ['Preferences', 'Help'],
  );
  await page.route('**/api/admin/preferences', (route) =>
    route.fulfill({ status: 403, json: { error: 'Shop mismatch' } }),
  );
  await page.reload();
  await page.getByText('This setting couldn’t be loaded. Reload the page to try again.').first().waitFor();
  assert.equal(await page.locator('s-clickable[href="/admin/settings/billing"]').count(), 1);
});

test('orders say which permission is missing only when the server says so', { timeout: 60000 }, async (t) => {
  const { page, base } = await refused(t, noProducts);
  const order = '/admin/orders/d841ee12-2075-4101-b3bc-429ad31a4059';
  let status = 403;
  let json: object = noOrders;
  await page.route('**/api/purchases/**', (route) => route.fulfill({ status, json }));
  await page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [], nextCursor: null, canEdit: true } }),
  );
  await page.route('**/api/admin/preferences', (route) => route.fulfill({ json: preferences }));
  for (const path of ['/admin/home', '/admin/orders', order]) {
    await page.goto(base + path);
    await page.getByText(ordersNotice, { exact: true }).waitFor();
    assert.equal(await page.locator('s-page s-banner').count(), 0, path);
  }
  for (const [answer, code] of [
    [403, 'SHOP_MISMATCH'],
    [401, 'UNAUTHORIZED'],
  ] as const) {
    status = answer;
    json = { ...noOrders, code };
    for (const [path, heading] of [
      ['/admin/orders', 'Orders unavailable'],
      [order, 'Order access unavailable'],
    ] as const) {
      await page.goto(base + path);
      await page.locator(`s-banner[heading="${heading}"]`).waitFor();
      assert.equal(await page.getByText(ordersNotice, { exact: true }).count(), 0, `${path} ${code}`);
    }
  }
});

test('the app menu leaves out what the server refused, for that person and shop only', {
  timeout: 60000,
}, async (t) => {
  const { page, base } = await refused(t, noProducts);
  const everything = ['home', 'products', 'orders', 'methods', 'settings'];
  let person = 'packer';
  let shop = 'one.myshopify.com';
  let products = false;
  await page.exposeFunction('hostIdentity', () => ({ person }));
  await page.addInitScript(() => {
    const shop = new URL(location.href).searchParams.get('shop') ?? '';
    window.shopify = {
      config: { shop },
      idToken: async () => {
        const { person } = await (window as unknown as { hostIdentity(): Promise<{ person: string }> }).hostIdentity();
        return `h.${btoa(JSON.stringify({ sub: person }))}.s`;
      },
    };
    // What Shopify's own menu is given first, before any answer.
    new MutationObserver((_, observer) => {
      const menu = document.querySelector('s-app-nav');
      if (!menu) return;
      observer.disconnect();
      document.documentElement.dataset.firstMenu = [...menu.children]
        .map((link) => link.getAttribute('data-admin-nav'))
        .join();
    }).observe(document, { childList: true, subtree: true });
  });
  await page.route('**/api/admin/preferences', (route) =>
    products ? route.fulfill({ json: preferences }) : route.fallback(),
  );
  const open = async (path: string) => {
    await page.goto(`${base}${path}?shop=${shop}`);
    await page.locator('s-app-nav').waitFor({ state: 'attached' });
  };
  const menuIs = async (names: string[]) => {
    await page.waitForFunction(
      (expected) =>
        [...document.querySelectorAll('s-app-nav > *')].map((link) => link.getAttribute('data-admin-nav')).join() ===
        expected,
      names.join(),
    );
  };
  const firstMenu = () => page.evaluate(() => document.documentElement.dataset.firstMenu);

  await open('/admin/settings');
  assert.equal(await firstMenu(), everything.join(), 'nothing is known yet');
  await menuIs(['home', 'orders', 'settings']);
  await open('/admin/orders');
  assert.equal(await firstMenu(), 'home,orders,settings', 'remembered before the first answer');

  shop = 'two.myshopify.com';
  await open('/admin/orders');
  assert.equal(await firstMenu(), everything.join(), 'another shop');

  shop = 'one.myshopify.com';
  person = 'owner';
  await open('/admin/orders');
  await menuIs(everything);

  person = 'packer';
  await open('/admin/settings');
  await menuIs(['home', 'orders', 'settings']);
  products = true;
  await open('/admin/settings');
  await menuIs(everything);

  await page.route('**/api/purchases/**', (route) => route.fulfill({ status: 403, json: noOrders }));
  await open('/admin/orders');
  await menuIs(['home', 'products', 'methods', 'settings']);
});
