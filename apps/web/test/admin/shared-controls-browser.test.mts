import { required } from './support/fixtures.mts';
import './support/browser-state.mts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { chromium } from 'playwright';
import {
  purchaseId as id,
  serveShopifyScripts,
  startAdminServer,
  purchaseView as view,
} from './support/purchase-route.mts';

async function fixture(t: TestContext, apiKey = '11111111111111111111111111111111') {
  const { base, stop } = await startAdminServer({ SHOPIFY_CLIENT_ID: apiKey });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await stop();
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  if (apiKey) await page.addInitScript(() => (window.shopify = { idToken: async () => 'synthetic-purchase-actor' }));
  await serveShopifyScripts(page);
  await page.route('https://cdn.shopify.com/shopifycloud/admin-ui-foundations/icons/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"></svg>',
    }),
  );
  return { page, base };
}
test('private artwork uses the Polaris drop zone and keeps verified upload actions inside Polaris', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  let uploads = 0;
  let downloads = 0;
  let current = view();
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork{,?*}`, (r) => {
    assert.deepEqual(r.request().postDataJSON(), {
      expectedVersion: 0,
      groupIndex: 0,
      placementId: 'front',
      assetId: asset,
    });
    current = {
      ...current,
      artworkVersion: 1,
      artworkState: 'READY',
      artworkEvents: [
        {
          eventId: 'ba863bee-d356-4c73-a5dd-9a57d2610e6b',
          version: 1,
          kind: 'ATTACH',
          groupIndex: 0,
          placementId: 'front',
          assetId: asset,
          expiresAt,
          erasedAt: null,
        },
      ],
      groups: current.groups.map((group) => ({
        ...group,
        placements: group.placements.map((placement) => ({
          ...placement,
          currentAssetId: asset,
          currentExpiresAt: expiresAt,
        })),
      })),
    };
    return r.fulfill({ json: current });
  });
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?name=*`, (r) => {
    downloads++;
    return r.fulfill({ json: { url: 'https://private.example/original.svg', expiresAt } });
  });
  await page.route('**/api/artwork', (r) => {
    uploads++;
    return r.fulfill({
      json: { assetId: asset, expiresAt, upload: { url: 'https://private.example/q', headers: {} } },
    });
  });
  await page.route('https://private.example/**', (r) =>
    r.request().url().endsWith('/original.svg')
      ? r.fulfill({
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
          contentType: 'image/svg+xml',
          headers: { 'Content-Disposition': 'attachment; filename="verified-original.svg"' },
        })
      : r.fulfill({
          status: 200,
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
            'base64',
          ),
          contentType: 'image/png',
          headers: { 'Access-Control-Allow-Origin': '*' },
        }),
  );
  await page.route(`**/api/artwork/${asset}/**`, (r) =>
    r.fulfill({
      json: r.request().url().endsWith('/status')
        ? { state: 'USABLE', expiresAt }
        : r.request().url().endsWith('/preview')
          ? { url: 'https://private.example/preview.png', width: 10, height: 10, expiresAt }
          : r.request().url().endsWith('/download')
            ? { url: 'https://private.example/original.svg', expiresAt }
            : {},
    }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  const placement = page.getByRole('region', { name: 'Artwork Chest', exact: true });
  await placement.getByRole('button', { name: 'Attach artwork', exact: true }).click();
  const artwork = placement.getByRole('region', { name: 'Private artwork', exact: true });
  await artwork.waitFor();
  assert.equal(await artwork.locator('s-drop-zone').count(), 1, 'The merchant file picker is a Polaris drop zone');
  assert.equal(
    await artwork.evaluate((el) => el.querySelectorAll('input,button,a,select,textarea').length),
    0,
    'No default native controls in merchant light DOM',
  );
  await artwork
    .locator('input[type=file]')
    .setInputFiles({ name: 'safe.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await artwork.getByRole('img', { name: 'Verified artwork preview', exact: true }).waitFor();
  assert.equal(uploads, 1, 'One selected file admits exactly one upload');
  assert.equal(
    await artwork.getByRole('button', { name: 'Prepare original download', exact: true }).count(),
    0,
    'Unattached uploads do not expose a purchase original download',
  );
  assert.equal(await placement.getByRole('button', { name: 'Download file', exact: true }).count(), 0);
  assert.equal(downloads, 0, 'No original download authority is requested for an unattached upload');
  await artwork.getByRole('img', { name: 'Verified artwork preview', exact: true }).waitFor();
  await placement.getByRole('button', { name: 'Attach artwork', exact: true }).click();
  const original = placement.getByRole('button', { name: 'Download file', exact: true });
  await original.waitFor();
  const pendingDownload = page.waitForEvent('download');
  await original.click();
  const downloaded = await pendingDownload;
  assert.equal(downloaded.suggestedFilename(), 'verified-original.svg');
  assert.equal(downloads, 1, 'The attached original is fetched through the purchase-scoped authority');
  assert.equal(await placement.locator('s-button').filter({ hasText: 'Download file' }).count(), 1);
  assert.equal(await placement.evaluate((el) => el.querySelectorAll('input,button,a,select,textarea').length), 0);
});

test('missing app configuration renders stable Polaris recovery without bootstrapping private application work', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t, '');
  const apiRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url());
  });
  await page.clock.install();
  const response = await page.goto(`${base}/admin/products`);
  assert.equal(required(response).status(), 503);
  const heading = page.getByRole('heading', { name: 'Application unavailable', exact: true });
  await heading.waitFor();
  assert.equal(await page.locator('s-page[heading="Application unavailable"]').count(), 1);
  assert.equal(await page.locator('s-banner[heading="Insignia could not open"][tone="critical"]').count(), 1);
  const link = page.getByRole('link', { name: 'Return to Shopify Admin', exact: true });
  assert.equal(await link.getAttribute('href'), 'https://admin.shopify.com');
  assert.equal(await link.getAttribute('target'), '_top');
  assert.equal(await page.locator('#admin-route-skeleton').count(), 0);
  assert.equal(await page.locator('[inert]').count(), 0);
  assert.equal(
    await page.locator('script[src*="app-bridge"], meta[name="shopify-api-key"], s-app-nav, astro-island').count(),
    0,
  );
  assert.deepEqual([...apiRequests], []);
  await page.clock.fastForward(15000);
  assert.equal(await heading.isVisible(), true);
  assert.equal(await link.isVisible(), true);
  assert.equal(await page.getByText('Interface unavailable', { exact: true }).count(), 0);
  assert.equal(await page.locator('[inert], #admin-route-skeleton').count(), 0);
  await page.screenshot({ path: '/tmp/insignia-canonical-unavailable-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '/tmp/insignia-canonical-unavailable-mobile.png', fullPage: true });
  assert.deepEqual([...apiRequests], []);
});

// Selected Methods resource browsing, cancel, save, loss recovery and deletion now run
// through the actual selected route in selected-methods-browser.test.mts.
