import './support/browser-state.mts';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { browserFixture, routePolaris } from './support/selected-browser.mts';

test('merchant can recover a failed privacy lookup and download exact requested data without claiming customer delivery', {
  timeout: 20000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const base = server.base;
  const shell = await fetch(`${base}/admin/settings/privacy`);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('cache-control'), 'private, no-store');
  assert.equal((await shell.text()).includes('2026-10-31'), false, 'bare shell has no private provider facts');
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-privacy-actor' };
  });
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (r) => r.fulfill({ body: '' }));
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/static/fonts/**', (r) => r.fulfill({ body: '' }));
  const inbox = '83cec3c3-6010-4941-9743-99ea655a9999',
    purchase = '9f959f81-f169-4848-a190-0b0059db8888';
  const receipt = {
    inboxId: inbox,
    requestId: '19',
    receivedAt: '2026-10-17T10:00:00Z',
    fulfillBy: '2026-11-16T10:00:00Z',
    requestedOrderCount: 1,
  };
  let failing = true;
  let denied = false;
  await page.route('**/api/purchases/v1/privacy**', (route) => {
    assert.equal(route.request().headers().authorization, 'Bearer synthetic-privacy-actor');
    const path = new URL(route.request().url()).pathname;
    if (denied) return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
    if (failing) return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
    if (path.endsWith('/privacy')) return route.fulfill({ json: { items: [receipt] } });
    if (path.endsWith(`/orders/${purchase}`))
      return route.fulfill({ json: { order: { originalTotalMinor: '2001' }, designs: [] } });
    return route.fulfill({
      json: { ...receipt, orders: [{ orderId: 'gid://shopify/Order/909', purchaseId: purchase }] },
    });
  });
  await page.goto(`${base}/admin/settings/privacy`);
  await page.getByRole('alert').waitFor();
  failing = false;
  await page.getByRole('button', { name: 'Refresh requests' }).click();
  await page.getByRole('button', { name: 'Open request' }).click();
  await page.getByRole('link', { name: 'Original artwork and retained preview' }).waitFor();
  await page.screenshot({ path: '/tmp/insignia-canonical-privacy-desktop.png', fullPage: true });
  assert.equal(
    await page.getByRole('link', { name: 'Original artwork and retained preview' }).getAttribute('href'),
    `/admin/orders/${purchase}`,
  );
  await page.getByText('Downloading here does not confirm delivery to the customer.', { exact: false }).waitFor();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download order data' }).click();
  const download = await downloaded;
  assert.equal(download.suggestedFilename(), `insignia-order-${purchase}.json`);
  assert.deepEqual(JSON.parse(await readFile(await download.path(), 'utf8')), {
    order: { originalTotalMinor: '2001' },
    designs: [],
  });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/insignia-canonical-privacy-mobile.png', fullPage: true });
  denied = true;
  await page.getByRole('button', { name: 'Open request', exact: true }).click();
  await page
    .locator('s-banner')
    .filter({ hasText: 'Reopen Insignia from Shopify Admin to verify your access.' })
    .waitFor();
  await page.screenshot({ path: '/tmp/insignia-canonical-privacy-denied-mobile.png', fullPage: true });
  assert.equal(await page.getByRole('button', { name: 'Open request', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Download request summary (JSON)', exact: true }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Original artwork and retained preview', exact: true }).count(), 0);
});

test('the privacy page follows the merchant language, with the due date in that language', {
  timeout: 20000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-privacy-actor' };
  });
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (r) => r.fulfill({ body: '' }));
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/static/fonts/**', (r) => r.fulfill({ body: '' }));
  const request = {
    inboxId: '83cec3c3-6010-4941-9743-99ea655a9999',
    requestId: '19',
    receivedAt: '2026-10-17T10:00:00Z',
    fulfillBy: '2026-11-16T10:00:00Z',
    requestedOrderCount: 0,
  };
  await page.route('**/api/purchases/v1/privacy**', (route) =>
    route.fulfill({
      json: new URL(route.request().url()).pathname.endsWith('/privacy')
        ? { items: [request] }
        : { ...request, orders: [] },
    }),
  );
  await page.goto(`${server.base}/admin/settings/privacy?locale=nl`);
  await page.getByText('16 nov 2026, 10:00 UTC').waitFor();
  await page.getByRole('button', { name: 'Verzoek openen' }).click();
  await page
    .getByText('Insignia bewaart geen apart profiel met contactgegevens van de klant.', { exact: false })
    .waitFor();
  await page.getByText('bevestig je niet dat de klant de gegevens heeft ontvangen.', { exact: false }).waitFor();
  assert.equal(await page.getByText(/Request|Download order|Customer privacy/u).count(), 0);
});

test('the privacy page is English throughout when the merchant language cannot load', {
  timeout: 20000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-privacy-actor' };
  });
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (r) => r.fulfill({ body: '' }));
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/static/fonts/**', (r) => r.fulfill({ body: '' }));
  await page.route('**/admin-nl.*.js', (route) => route.abort());
  await page.route('**/api/purchases/v1/privacy**', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto(`${server.base}/admin/settings/privacy?locale=nl`);
  await page.getByText('No data requests are currently available.').waitFor();
  assert.deepEqual(
    await page.locator('s-page, s-section').evaluateAll((items) => items.map((item) => item.getAttribute('heading'))),
    ['Customer privacy requests', 'Data requests'],
  );
});

test('refreshing and opening a request keep the keyboard, say the result and expose the order reference state', {
  timeout: 20000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.shopify = { idToken: async () => 'synthetic-privacy-actor' };
  });
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (r) => r.fulfill({ body: '' }));
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/static/fonts/**', (r) => r.fulfill({ body: '' }));
  const request = {
    inboxId: '83cec3c3-6010-4941-9743-99ea655a9999',
    requestId: '19',
    receivedAt: '2026-10-17T10:00:00Z',
    fulfillBy: '2026-11-16T10:00:00Z',
    requestedOrderCount: 1,
  };
  let calls = 0;
  let release: (() => void) | undefined;
  let hold = false;
  await page.route('**/api/purchases/v1/privacy**', async (route) => {
    calls += 1;
    if (hold) await new Promise<void>((resolve) => (release = resolve));
    await route.fulfill({
      json: new URL(route.request().url()).pathname.endsWith('/privacy')
        ? { items: [request] }
        : { ...request, orders: [{ orderId: 'gid://shopify/Order/909', purchaseId: null }] },
    });
  });
  await page.goto(`${server.base}/admin/settings/privacy`);
  const open = page.getByRole('button', { name: 'Open request' });
  await open.waitFor();
  assert.equal(await page.title(), 'Customer privacy requests · Insignia');
  const focused = page.locator(':focus');
  const refresh = page.getByRole('button', { name: 'Refresh requests' });
  const status = page.locator('[aria-live="polite"][aria-atomic="true"]:not([role])');
  assert.equal(await status.textContent(), '');

  hold = true;
  await refresh.press('Enter');
  await page.waitForFunction(() => document.querySelector('s-table')?.hasAttribute('loading'));
  await refresh.and(focused).waitFor();
  await page.keyboard.press('Enter');
  assert.equal(calls, 2, 'a repeated press while it works sends nothing');
  release?.();
  await status.getByText('Requests refreshed.', { exact: true }).waitFor();
  await refresh.and(focused).waitFor();

  await open.press('Enter');
  await expectCalls(() => calls === 3);
  assert.equal(await status.textContent(), '', 'the earlier result is no longer said');
  release?.();
  await page.getByRole('region', { name: 'Request 19', exact: true }).and(focused).waitFor();

  await page.getByRole('button', { name: 'Show Shopify order reference', exact: true }).press('Enter');
  await page.getByText('gid://shopify/Order/909').waitFor();
  await page.getByRole('button', { name: 'Hide Shopify order reference', exact: true }).and(focused).press('Enter');
  await page.getByText('gid://shopify/Order/909').waitFor({ state: 'hidden' });
});

async function expectCalls(reached: () => boolean) {
  for (let attempt = 0; attempt < 100 && !reached(); attempt += 1) await new Promise((r) => setTimeout(r, 20));
  assert.ok(reached());
}

test('the privacy page sets its heading again once it is revealed, so App Bridge shows it', {
  timeout: 20000,
}, async (t) => {
  const { source, server, browser } = await browserFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.shopify = Object.assign({ idToken: async () => 'synthetic-privacy-actor' }, { ready: Promise.resolve() });
    const headings: (string | null)[] = [];
    Reflect.set(window, 'headingsAfterReveal', headings);
    document.addEventListener('insignia:admin-revealed', () => {
      const target = document.querySelector('s-page[heading]');
      if (target)
        new MutationObserver(() => headings.push(target.getAttribute('heading'))).observe(target, {
          attributeFilter: ['heading'],
        });
    });
  });
  await page.route('https://cdn.shopify.com/shopifycloud/app-bridge.js', (r) => r.fulfill({ body: '' }));
  await routePolaris(page, source);
  await page.route('https://cdn.shopify.com/static/fonts/**', (r) => r.fulfill({ body: '' }));
  await page.route('**/api/purchases/v1/privacy**', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto(`${server.base}/admin/settings/privacy`);
  await page.waitForFunction(() => Reflect.get(window, 'headingsAfterReveal').length > 0);
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'headingsAfterReveal')), [
    'Customer privacy requests',
  ]);
});
