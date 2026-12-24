import type { PurchaseView } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { readGeometry } from './support/merchant-draft.mts';
import './support/browser-state.mts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright';
import {
  purchaseId as id,
  serveShopifyScripts,
  startAdminServer,
  purchaseView as view,
} from './support/purchase-route.mts';

/** `env` adds server settings, such as a monthly billing policy. */
async function fixture(t: TestContext, env: Record<string, string> = {}) {
  const { base, stop } = await startAdminServer(env);
  const browser = await chromium.launch();
  let diagnostics = async () => {};
  t.after(async () => {
    try {
      await diagnostics();
    } finally {
      await browser.close();
      await stop();
    }
  });
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const dir = new URL('../../../../.m1-artifacts/purchase-browser/', import.meta.url);
  await mkdir(dir, { recursive: true });
  diagnostics = async () => {
    const name = t.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 100);
    if (!page.isClosed()) {
      await page.screenshot({ path: new URL(`${name}.png`, dir).pathname });
      await writeFile(new URL(`${name}.aria.txt`, dir), await page.locator('body').ariaSnapshot());
    }
    assert.deepEqual(errors, [], 'Purchase route must not throw unhandled browser errors');
  };
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => (window.shopify = { idToken: async () => 'synthetic-purchase-actor' }));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    return route.abort('blockedbyclient');
  });
  for (const pattern of ['https://cdn.shopify.com/**/icons/**', 'https://cdn.shopify.com/**/experimental/**'])
    await page.route(pattern, (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"/>',
      }),
    );
  await serveShopifyScripts(page);
  return { page, base };
}

// These declarations live in the iframe; synthetic host dispatch opens the real
// selected menu. This does not claim native Shopify host observation.
async function openOrderActions(page: Page) {
  await page
    .locator('s-button[slot="secondary-actions"]')
    .filter({ hasText: 'More actions' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => {
      button.click();
      const menu = document.getElementById(button.commandFor);
      if (!menu) throw new Error('The declared order menu target is missing');
    });
}
function orderBadges(page: Page) {
  return page.locator('.purchase-detail-primary .admin-record-id s-badge');
}
function exportActions(page: Page) {
  return page.locator('s-button').filter({ hasText: /^(Production sheet|Download artwork)$/ });
}
function orderMenuItem(page: Page, label: string) {
  return page.locator('s-menu > s-button').filter({ hasText: new RegExp(`^${label}$`) });
}
async function orderAction(page: Page, label: string) {
  await openOrderActions(page);
  // Shopify renders this menu outside the iframe. Dispatch its actual declared
  // callback rather than mounting a replacement menu or claiming native proof.
  await orderMenuItem(page, label).evaluate((button: HTMLElementTagNameMap['s-button']) => {
    if (button.disabled) throw new Error('The declared order action is disabled');
    button.click();
    if (button.commandFor) {
      const target = document.getElementById(button.commandFor);
      if (target?.localName !== 's-modal') throw new Error('Order action modal target is missing');
      (target as HTMLElementTagNameMap['s-modal']).showOverlay();
    }
  });
}
async function refreshPurchase(page: Page) {
  await orderAction(page, 'Refresh');
}
async function lockArtwork(page: Page) {
  await orderAction(page, 'Lock artwork');
  await page
    .locator('s-modal[heading="Lock artwork for production?"]')
    .getByRole('button', { name: 'Lock artwork', exact: true })
    .click();
}
async function downloadOriginal(page: Page) {
  const downloaded = page.waitForEvent('download');
  await page
    .getByRole('region', { name: 'Artwork Chest', exact: true })
    .getByRole('button', { name: 'Download file', exact: true })
    .click();
  const result = await downloaded;
  assert.equal(result.suggestedFilename(), 'verified-original.svg');
}
async function openPurchasedPreview(page: Page) {
  const trigger = page.getByRole('button', { name: 'View design', exact: true });
  await trigger.click({ trial: true });
  const shown = page
    .locator('s-modal[heading="Design preview"]')
    .evaluate(
      (modal) => new Promise<void>((resolve) => modal.addEventListener('aftershow', () => resolve(), { once: true })),
    );
  await trigger.click();
  await shown;
  const version = page.getByRole('combobox', { name: 'Artwork version', exact: true });
  if (await version.count()) await version.selectOption('purchased');
}
test('merchant sees exact historical economics and erased detail never offers new artwork work', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const shell = await fetch(`${base}/admin/orders/${id}`);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('cache-control'), 'private, no-store');
  assert.match(
    required(shell.headers.get('content-security-policy')),
    /connect-src 'self' https:\/\/cdn\.shopify\.com\/shopifycloud\/admin-ui-foundations\/icons\/ https:\/\/cdn\.shopify\.com\/shopifycloud\/admin-ui-foundations\/experimental\/ https:\/\/private\.example;/,
  );
  assert.equal((await shell.text()).includes('9007199254740993'), false, 'SSR does not load private order economics');
  let current = view();
  // The original order timestamp supplies a stable explicit UTC-format assertion.
  current.orderName = '#1001';
  required(current.lines[0]).title = 'Purchased cotton shirt';
  required(current.lines[0]).variantTitle = 'Blue / Large';
  await page.route(`**/api/purchases/v1/${id}`, (r) => {
    assert.equal(r.request().headers().authorization, 'Bearer synthetic-purchase-actor');
    return r.fulfill({ json: current });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByText('USD 90,071,992,547,409.93', { exact: true }).waitFor();
  const navigation = page.locator('s-app-nav');
  await navigation
    .locator('s-link')
    .filter({ hasText: /^Products$/ })
    .waitFor({ state: 'attached' });
  await navigation
    .locator('s-link')
    .filter({ hasText: /^Orders$/ })
    .waitFor({ state: 'attached' });
  assert.equal(
    await navigation
      .locator('s-link')
      .filter({ hasText: /^Settings$/ })
      .getAttribute('href'),
    '/admin/settings',
  );
  await page.getByRole('heading', { name: 'Payment information', exact: true }).waitFor();
  const primary = await page
    .getByRole('region', { name: 'Purchased cotton shirt customization', exact: true })
    .boundingBox();
  const summary = await page.getByRole('heading', { name: 'Payment information', exact: true }).boundingBox();
  assert.ok(primary && summary && summary.x > primary.x, 'artwork task is primary; order metadata sits beside it');
  assert.ok(primary && primary.y < 240, 'artwork starts in the initial desktop fold');
  await page.getByText('#1001', { exact: true }).waitFor();
  await page.getByText('Blue / Large', { exact: true }).first().waitFor();
  assert.equal(await page.getByText('gid://shopify/Order/1', { exact: true }).isVisible(), false);
  assert.equal(
    await page.locator('s-text[data-date-time="2026-10-12T12:00:00Z"]').innerText(),
    'Oct 12, 2026, 12:00 PM UTC',
  );
  await page.getByText('Design preview unavailable', { exact: true }).waitFor();
  // Missing artwork the merchant can still collect keeps its status and its export actions.
  await orderBadges(page)
    .filter({ hasText: /^Artwork needed$/ })
    .waitFor();
  assert.equal(await exportActions(page).count(), 2);
  await openOrderActions(page);
  assert.equal(
    await orderMenuItem(page, 'Lock artwork').evaluate((button: HTMLElementTagNameMap['s-button']) => button.disabled),
    true,
  );
  await page.keyboard.press('Escape');
  await page.screenshot({ path: '/tmp/insignia-m8-local-order-demo.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    'purchase fits a narrow merchant viewport',
  );
  await page.screenshot({ path: '/tmp/insignia-lean-local-order-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  current = view('ERASED');
  await refreshPurchase(page);
  await page
    .getByText('Customization details and original artwork are no longer available. Order amounts remain available.', {
      exact: true,
    })
    .waitFor();
  current = { ...view('ERASED'), erasedByUninstall: true };
  await refreshPurchase(page);
  await page
    .getByText(
      'This order’s customization details and original artwork were deleted after Insignia was uninstalled. Order amounts remain available.',
      { exact: true },
    )
    .waitFor();
  current = { ...view('ERASED'), recordedWithoutDesign: true, priceDiffers: true };
  await refreshPurchase(page);
  await page
    .getByText(
      'The design is no longer available for this order. If this is a copy of an earlier order, check that one. Otherwise ask the customer for the artwork before you start production.',
      { exact: true },
    )
    .waitFor();
  await page
    .getByText(
      'The price in this order differs from the price the customer saw when customizing. Check that it includes the customization.',
      { exact: true },
    )
    .waitFor();
  await page.getByRole('heading', { name: 'Order 1', exact: true }).waitFor();
  assert.equal(await page.locator('s-drop-zone input[type=file]').count(), 0);
  // #816: erased design detail cannot be collected, so the order says so and offers no export that cannot succeed.
  await orderBadges(page)
    .filter({ hasText: /^Artwork unavailable$/ })
    .waitFor();
  assert.equal(
    await page
      .locator('s-badge')
      .filter({ hasText: /^Artwork needed$/ })
      .count(),
    0,
  );
  assert.equal(await exportActions(page).count(), 0);
  await page.getByText('USD 90,071,992,547,409.93', { exact: true }).waitFor();
});
test('merchant attaches verified upload, locks exact version, and permission loss removes private work', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let current = view();
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  let denied = false;
  let attachment: unknown;
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.route('**/api/artwork', (r) =>
    r.fulfill({ json: { assetId: asset, expiresAt, upload: { url: 'https://private.example/q', headers: {} } } }),
  );
  await page.route('https://private.example/**', (r) =>
    r.request().url().endsWith('.svg')
      ? r.fulfill({
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
          contentType: 'image/svg+xml',
          headers: { 'Content-Disposition': 'attachment; filename="verified-original.svg"' },
        })
      : r.fulfill({
          status: 200,
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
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
          ? {
              url: 'https://private.example/preview.png',
              width: 10,
              height: 10,
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            }
          : {},
    }),
  );
  await page.route(`**/api/purchases/v1/${id}/artwork`, (r) => {
    attachment = r.request().postDataJSON();
    current = {
      ...current,
      artworkVersion: 1,
      artworkState: 'READY',
      groups: current.groups.map((g) => ({
        ...g,
        placements: g.placements.map((p) => ({ ...p, currentAssetId: asset, currentExpiresAt: expiresAt })),
      })),
      artworkEvents: [
        {
          eventId: 'event1',
          version: 1,
          kind: 'ATTACH',
          groupIndex: 0,
          placementId: 'front',
          assetId: asset,
          expiresAt,
          erasedAt: null,
        },
      ],
    };
    return r.fulfill({ json: current });
  });
  await page.route(`**/api/purchases/v1/${id}/lock`, (r) => {
    assert.deepEqual(r.request().postDataJSON(), { expectedVersion: 1 });
    current = { ...current, artworkVersion: 2, artworkState: 'ARTWORK_LOCKED' };
    return r.fulfill({ json: current });
  });
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?name=*`, (r) =>
    r.fulfill(
      denied
        ? { status: 403, json: { error: 'DENIED' } }
        : {
            json: {
              url: 'https://private.example/original.svg',
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            },
          },
    ),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  await page
    .getByRole('region', { name: 'Artwork Chest', exact: true })
    .getByRole('button', { name: 'Attach artwork', exact: true })
    .click();
  await page
    .locator('s-drop-zone input[type=file]')
    .setInputFiles({ name: 'safe.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await page.getByRole('img', { name: 'Verified artwork preview', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Attach artwork', exact: true }).click();
  await page.getByText('Artwork complete', { exact: true }).waitFor();
  assert.deepEqual(attachment, { expectedVersion: 0, groupIndex: 0, placementId: 'front', assetId: asset });
  await lockArtwork(page);
  await page.getByText('Artwork locked.', { exact: true }).waitFor();
  assert.equal(await page.locator('s-drop-zone input[type=file]').count(), 0);
  await downloadOriginal(page);
  denied = true;
  await page
    .getByRole('region', { name: 'Artwork Chest', exact: true })
    .getByRole('button', { name: 'Download file', exact: true })
    .click();
  await page
    .getByText('Your Shopify identity or permission could not be verified. Reopen from Shopify Admin.', { exact: true })
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Download file', exact: true }).count(), 0);
  assert.equal(await page.getByText('USD 90,071,992,547,409.93', { exact: true }).count(), 0);
});
/** The order page with its artwork uploader open, over private storage whose answers each test controls. */
async function openUploader(t: TestContext) {
  const { page, base } = await fixture(t);
  await page.clock.install();
  let skipped = 0;
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const storage = {
    preview: 'ok' as 'ok' | 'outage' | 'denied',
    /** Holds preview answers back until it resolves. */
    previewGate: undefined as Promise<void> | undefined,
    /** The reason the inspector stored when it refuses the next upload. */
    rejection: undefined as string | undefined,
    originalLifetimeMs: 7 * 86400000,
    admissions: 0,
    puts: 0,
    attachment: undefined as unknown,
  };
  // Leases are stamped on the page's clock, which `advance` moves ahead of this process.
  const after = (ms: number) => new Date(Date.now() + skipped + ms).toISOString();
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: view() }));
  await page.route(`**/api/purchases/v1/${id}/artwork`, (r) => {
    storage.attachment = r.request().postDataJSON();
    return r.fulfill({ json: view() });
  });
  await page.route('**/api/artwork', (r) => {
    storage.admissions++;
    return r.fulfill({
      json: {
        assetId: asset,
        expiresAt: after(7 * 86400000),
        upload: { url: 'https://private.example/q', headers: {} },
      },
    });
  });
  await page.route('https://private.example/**', (r) => {
    if (r.request().method() === 'PUT') storage.puts++;
    return r.fulfill({
      status: 200,
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
        'base64',
      ),
      contentType: 'image/png',
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'PUT, GET',
        'Access-Control-Allow-Headers': '*',
      },
    });
  });
  await page.route(`**/api/artwork/${asset}/**`, async (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith('/status'))
      return r.fulfill({
        json: {
          state: storage.rejection ? 'REJECTED' : 'USABLE',
          rejection: storage.rejection ?? null,
          expiresAt: after(storage.originalLifetimeMs),
        },
      });
    if (!path.endsWith('/preview')) return r.fulfill({ json: {} });
    await storage.previewGate;
    if (storage.preview === 'outage') return r.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
    if (storage.preview === 'denied') return r.fulfill({ status: 403, json: { error: 'DENIED' } });
    return r.fulfill({
      json: { url: 'https://private.example/preview.png', width: 10, height: 10, expiresAt: after(60000) },
    });
  });
  await page.goto(`${base}/admin/orders/${id}`);
  const placement = page.getByRole('region', { name: 'Artwork Chest', exact: true });
  await placement.getByRole('button', { name: 'Attach artwork', exact: true }).click();
  const attach = placement.getByRole('button', { name: 'Attach artwork', exact: true });
  return {
    page,
    storage,
    asset,
    attach,
    image: page.getByRole('img', { name: 'Verified artwork preview', exact: true }),
    /** Only a verified, still usable upload can be attached to the order. */
    attachable: () =>
      page
        .locator('.purchase-artwork-replacement-actions s-button[variant="primary"]')
        .evaluate((button: HTMLElementTagNameMap['s-button']) => !button.disabled),
    choose: (name: string, buffer = Buffer.from('<svg/>')) =>
      page.locator('s-drop-zone input[type=file]').setInputFiles({ name, mimeType: 'image/svg+xml', buffer }),
    advance: async (ms: number) => {
      skipped += ms;
      await page.clock.fastForward(ms);
    },
  };
}
const retryUploaded = 'Retry uploaded artwork';
const retryPreview = 'Retry artwork preview';

test('a refused artwork tells the merchant which limit it broke, and the next file can still be attached', {
  timeout: 20000,
}, async (t) => {
  const { page, storage, image, attachable, choose } = await openUploader(t);
  const said = (text: string) => page.getByText(text, { exact: true }).waitFor();
  await said('Up to 5 MB.');
  await choose('heavy.svg', Buffer.alloc(5 * 1024 * 1024 + 1));
  await said('Choose an image no larger than 5 MB.');
  assert.equal(storage.admissions, 0, 'a file over the byte limit is never sent');
  for (const [rejection, text] of [
    [
      'DIMENSIONS_TOO_LARGE',
      'This image is too large (max 12000 px per side and 40 megapixels). Resize it and try again.',
    ],
    ['TOO_LARGE_TO_PROCESS', 'This image is too large to check. Resize it and try again.'],
    ['INSPECTION_REJECTED', "We can't use this file. Save it as a PNG and try again."],
  ] as const) {
    storage.rejection = rejection;
    await choose(`${rejection}.svg`);
    await said(text);
    assert.equal(await image.count(), 0);
    assert.equal(await attachable(), false);
  }
  storage.rejection = undefined;
  await choose('small.svg');
  await image.waitFor();
  assert.equal(await attachable(), true);
});

test('a preview outage after upload keeps the completed upload for retry and does not offer it for attachment', {
  timeout: 30000,
}, async (t) => {
  const { page, storage, asset, attach, image, attachable, choose } = await openUploader(t);
  storage.preview = 'outage';
  await choose('logo.svg');
  // The preview is asked for three times, with 2 and 5 seconds between.
  await page
    .getByText('Artwork upload could not be completed. Try again.', { exact: true })
    .waitFor({ timeout: 15_000 });
  assert.equal(await image.count(), 0);
  assert.equal(await attachable(), false);
  storage.preview = 'ok';
  await page.getByRole('button', { name: retryUploaded, exact: true }).click();
  await image.waitFor();
  assert.equal(storage.admissions, 1, 'the retry reuses the admitted upload');
  assert.equal(storage.puts, 1, 'the retry does not send the file again');
  assert.equal(await page.getByRole('button', { name: retryUploaded, exact: true }).count(), 0);
  await attach.click();
  await page.waitForFunction(() => !document.querySelector('.purchase-artwork-replacement-actions'));
  assert.deepEqual(storage.attachment, { expectedVersion: 0, groupIndex: 0, placementId: 'front', assetId: asset });
});

test('an uploaded preview lease renews without reupload, and original expiry or permission loss removes the upload', {
  timeout: 20000,
}, async (t) => {
  const { page, storage, image, attachable, choose, advance } = await openUploader(t);
  await choose('logo.svg');
  await image.waitFor();
  assert.equal(await attachable(), true);

  storage.preview = 'outage';
  const gate = Promise.withResolvers<void>();
  storage.previewGate = gate.promise;
  const renewal = page.waitForRequest((request) => request.url().endsWith('/preview'));
  await advance(61000);
  await renewal;
  assert.equal(await image.count(), 0, 'an expired URL must leave the display while its renewal is pending');
  gate.resolve();
  await page.getByText('Preview unavailable. Retry the preview.', { exact: true }).waitFor();
  assert.equal(await image.count(), 0, 'an expired URL stays gone after a failed renewal');
  assert.equal(await attachable(), true, 'a preview failure keeps the verified upload selected');
  storage.preview = 'ok';
  await page.getByRole('button', { name: retryPreview, exact: true }).click();
  await page.getByText('Artwork preview renewed.', { exact: true }).waitFor();
  await image.waitFor();
  assert.match(required(await page.locator('s-image').getAttribute('src')), /^blob:/);
  assert.equal(storage.admissions, 1);
  assert.equal(storage.puts, 1);

  storage.originalLifetimeMs = 30000;
  await choose('short-lived.svg');
  assert.equal(await image.count(), 0, 'a new file replaces the earlier preview at once');
  await image.waitFor();
  await advance(31000);
  await page.getByText('Artwork expired. Upload it again.', { exact: true }).waitFor();
  assert.equal(await image.count(), 0);
  assert.equal(await attachable(), false);
  assert.equal(await page.getByRole('button', { name: retryPreview, exact: true }).count(), 0);

  storage.originalLifetimeMs = 7 * 86400000;
  await choose('third.svg');
  await image.waitFor();
  storage.preview = 'denied';
  await advance(61000);
  await page
    .getByText('Your Shopify identity or permission could not be verified. Reopen from Shopify Admin.', { exact: true })
    .waitFor();
  assert.equal(await image.count(), 0);
  assert.equal(await page.locator('s-drop-zone').count(), 0, 'permission loss removes all private upload work');
});
test('stale lock stays READY and asks refresh without optimistic lock or fulfillment changes', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const current = view('READY');
  required(current.groups[0]).placements[0] = {
    ...required(required(current.groups[0]).placements[0]),
    currentAssetId: '0829a06c-e8c5-40aa-9167-4fb47e443231',
    currentExpiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  };
  let calls = 0;
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/lock`, (r) => {
    calls++;
    assert.deepEqual(r.request().postDataJSON(), { expectedVersion: 0 });
    return r.fulfill({ status: 409, json: { error: 'CONFLICT' } });
  });
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByText('Artwork complete', { exact: true }).waitFor();
  await lockArtwork(page);
  await page.getByText('Artwork changed. Refresh the order before continuing.', { exact: true }).waitFor();
  assert.equal(calls, 1);
  assert.equal(await page.getByText('Artwork complete', { exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: /fulfill|refund|unlock/i }).count(), 0);
});
test('erased selected artwork permits explicit replacement only while bound design detail remains and is unlocked', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let current: PurchaseView = {
    ...view(),
    artworkState: 'ERASED',
    artworkVersion: 1,
    artworkEvents: [
      {
        eventId: 'erased1',
        version: 1,
        kind: 'ATTACH',
        groupIndex: 0,
        placementId: 'front',
        assetId: null,
        expiresAt: null,
        erasedAt: '2026-10-13T00:00:00Z',
      },
    ],
  };
  required(current.groups[0]).placements[0] = {
    ...required(required(current.groups[0]).placements[0]),
    currentAssetId: null,
    currentExpiresAt: null,
    expired: true,
  };
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page
    .getByText('Current artwork is unavailable. Upload a replacement before customization details expire.', {
      exact: true,
    })
    .waitFor();
  await page
    .getByRole('region', { name: 'Artwork Chest', exact: true })
    .getByRole('button', { name: 'Attach artwork', exact: true })
    .click();
  assert.equal(await page.locator('s-drop-zone input[type=file]').count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Preview artwork', exact: true }).count(), 0);
  current = {
    ...current,
    artworkEvents: [
      ...current.artworkEvents,
      {
        eventId: 'lock2',
        version: 2,
        kind: 'LOCK',
        groupIndex: null,
        placementId: null,
        assetId: null,
        expiresAt: null,
        erasedAt: null,
      },
    ],
    artworkVersion: 2,
  };
  await refreshPurchase(page);
  await page.getByText('Current artwork is no longer available.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Replace artwork', exact: true }).count(), 0);
  assert.equal(await page.locator('s-drop-zone input[type=file]').count(), 0);
  current = { ...view(), groups: [], lines: [], exceptions: ['CONTEXT_UNVERIFIED'] };
  await refreshPurchase(page);
  await page
    .getByText(
      'Insignia couldn’t match this order to its design. Check the order in Shopify and ask the customer for the artwork before you start production.',
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByText('Artwork unavailable', { exact: true }).count(), 1);
  assert.equal(await page.locator('s-drop-zone input[type=file]').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Lock artwork', exact: true }).count(), 0);
  assert.equal(await page.getByText('Artwork status: Artwork needed', { exact: true }).count(), 0);
});
test('retention readback clears a displayed selected preview even when artwork version is unchanged', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const deadline = new Date(Date.now() + 86400000).toISOString();
  let current = view('READY');
  required(current.groups[0]).placements[0] = {
    ...required(required(current.groups[0]).placements[0]),
    currentAssetId: asset,
    currentExpiresAt: deadline,
  };
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/preview`, (r) =>
    r.fulfill({
      json: { url: 'https://private.example/old.png', expiresAt: new Date(Date.now() + 60000).toISOString() },
    }),
  );
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?name=*`, (r) =>
    r.fulfill({
      json: { url: 'https://private.example/old.svg', expiresAt: new Date(Date.now() + 60000).toISOString() },
    }),
  );
  await page.route('https://private.example/**', (r) =>
    r.request().url().endsWith('.svg')
      ? r.fulfill({
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
          contentType: 'image/svg+xml',
          headers: { 'Content-Disposition': 'attachment; filename="verified-original.svg"' },
        })
      : r.fulfill({
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
            'base64',
          ),
          contentType: 'image/png',
          headers: { 'Access-Control-Allow-Origin': '*' },
        }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  await downloadOriginal(page);
  await page.getByRole('button', { name: 'Preview artwork', exact: true }).click();
  await page.getByRole('img', { name: 'Verified PNG Chest', exact: true }).waitFor();
  await page.evaluate(() => {
    window.erasurePrivacyGap = false;
    new MutationObserver(() => {
      if (
        document.body.textContent.includes(
          'Current artwork is unavailable. Upload a replacement before customization details expire.',
        ) &&
        (document.querySelector('img[alt="Verified PNG Chest"]') ||
          Array.from(document.querySelectorAll('s-button')).some(
            (button) => button.textContent?.trim() === 'Download file',
          ))
      )
        window.erasurePrivacyGap = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  current = {
    ...current,
    artworkState: 'ERASED',
    groups: current.groups.map((g) => ({
      ...g,
      placements: g.placements.map((p) => ({ ...p, currentAssetId: null, currentExpiresAt: null, expired: true })),
    })),
  };
  await refreshPurchase(page);
  await page
    .getByText('Current artwork is unavailable. Upload a replacement before customization details expire.', {
      exact: true,
    })
    .waitFor();
  assert.equal(await page.getByRole('img', { name: 'Verified PNG Chest', exact: true }).count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Download verified original', exact: true }).count(), 0);
  assert.equal(
    await page.evaluate(() => window.erasurePrivacyGap),
    false,
    'no render may show erased current artwork, including before passive effects',
  );
});
test('a private preview is fetched without cookies or referrer, revoked on close, and never shows oversized or late bytes', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const current = view('READY');
  required(current.groups[0]).placements[0] = {
    ...required(required(current.groups[0]).placements[0]),
    currentAssetId: asset,
    currentExpiresAt: new Date(Date.now() + 86400000).toISOString(),
  };
  let file = 'first.png';
  const sent: Record<string, string>[] = [];
  const late = Promise.withResolvers<void>();
  await page.context().addCookies([
    {
      name: 'private-session',
      value: 'must-not-send',
      domain: 'private.example',
      path: '/',
      secure: true,
      sameSite: 'None',
    },
  ]);
  // The Admin page already forbids referrers. Serve it without that policy, so that
  // the assertion below is about the image request's own protection.
  await page.route(`${base}/admin/orders/${id}`, async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers['referrer-policy'];
    const document = await response.text();
    const pagePolicy = '<meta name="referrer" content="no-referrer"';
    assert.ok(document.includes(pagePolicy));
    await route.fulfill({ response, headers, body: document.replace(pagePolicy, '<meta name="unused"') });
  });
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/preview`, (r) =>
    r.fulfill({
      json: { url: `https://private.example/${file}`, expiresAt: new Date(Date.now() + 60000).toISOString() },
    }),
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
    'base64',
  );
  // Still a decodable PNG, so only the size limit can refuse it.
  const oversized = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 + 1 - png.length)]);
  await page.route('https://private.example/**', async (route) => {
    sent.push(await route.request().allHeaders());
    if (route.request().url().endsWith('late.png')) await late.promise;
    await route
      .fulfill({
        body: route.request().url().endsWith('large.png') ? oversized : png,
        contentType: 'image/png',
        // Allow cookies, so that sending them fails the assertion below and not the CORS check.
        headers: { 'Access-Control-Allow-Origin': base, 'Access-Control-Allow-Credentials': 'true' },
      })
      // An aborted request cannot be answered.
      .catch(() => {});
  });
  await page.addInitScript(() => {
    window.created = [];
    window.revoked = [];
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (value) => {
      const url = create(value);
      if (value instanceof Blob && value.type === 'image/png') window.created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      window.revoked.push(url);
      revoke(url);
    };
  });
  await page.goto(`${base}/admin/orders/${id}`);
  const open = page.getByRole('button', { name: 'Preview artwork', exact: true });
  const modal = page.locator('s-modal[heading="Artwork preview: Chest"]');
  const close = modal.getByRole('button', { name: 'Done', exact: true });
  const image = modal.locator('s-image');

  await open.click();
  await page.getByRole('img', { name: 'Verified PNG Chest', exact: true }).waitFor();
  const first = required(await image.getAttribute('src'));
  assert.match(first, /^blob:/);
  await page.waitForFunction(
    () => document.querySelector('s-modal s-image')?.shadowRoot?.querySelector('img')?.naturalWidth === 1,
  );
  assert.equal(required(sent[0]).cookie, undefined);
  assert.equal(required(sent[0]).referer, undefined);
  assert.deepEqual(await page.evaluate(() => window.revoked), []);
  await close.click();
  await page.waitForFunction(() => window.revoked.length > 0);
  assert.equal(await image.count(), 0);

  file = 'large.png';
  await open.click();
  await modal.getByText('Artwork image unavailable.', { exact: true }).waitFor();
  assert.equal(await image.count(), 0, 'oversized bytes cannot become an image');
  await close.click();

  file = 'late.png';
  const requested = page.waitForRequest('https://private.example/late.png');
  await open.click();
  await requested;
  const aborted = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url() === 'https://private.example/late.png',
  });
  await close.click();
  await aborted;
  late.resolve();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await image.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.created), [first], 'no other bytes became a blob URL');
  assert.deepEqual(await page.evaluate(() => window.revoked), [first]);
});
test('Shopify refund records describe requested facts without claiming settled payment', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let current: PurchaseView = {
    ...view(),
    isTest: true,
    refunds: [
      {
        refundId: 'refund-pending',
        occurredAt: '2026-10-13T00:00:00Z',
        currency: 'USD',
        amountMinor: '4500',
        lines: [{ lineId: 'line1', quantity: 1, amountMinor: '4500' }],
      },
    ],
  };
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByRole('heading', { name: 'Refund records', exact: true }).waitFor();
  await page.getByText('Test', { exact: true }).waitFor();
  await page
    .getByText('These records do not confirm settled funds. Check payment settlement in Shopify.', {
      exact: true,
    })
    .waitFor();
  await page.getByRole('button', { name: 'Show Refund details', exact: true }).click();
  await page.getByText('Purchased shirt: 1 recorded for refund, USD 45.00', { exact: true }).waitFor();
  assert.equal(await page.getByText(/1 refunded/).count(), 0);
  current = { ...current, isTest: null };
  await refreshPurchase(page);
  await page.getByText('Test', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('Test', { exact: true }).count(), 0);
});

test('a single-variant (Default Title) line shows no variant label; only a failed lookup says unavailable', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  // Shopify reports no variant title for a product's only "Default Title" variant.
  let current: PurchaseView = view();
  required(current.lines[0]).variantTitle = null;
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByRole('region', { name: 'Purchased shirt customization', exact: true }).waitFor();
  await page.getByText('× 2', { exact: true }).waitFor();
  assert.equal(await page.getByText('Variant name unavailable', { exact: true }).count(), 0);

  // A failed label lookup resolves neither the product nor the variant title.
  current = view();
  required(current.lines[0]).title = null;
  required(current.lines[0]).variantTitle = null;
  await refreshPurchase(page);
  await page.getByText('Variant name unavailable', { exact: true }).first().waitFor();
});

test('only an order paid in another currency shows how each surcharge was converted', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let order = view();
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: order }));
  await page.goto(`${base}/admin/orders/${id}`);
  const items = page.locator('.purchase-items');
  await items.getByText('Purchased shirt').waitFor();
  assert.equal(await items.getByText(/ at .* = /).count(), 0);
  const euro = { shopCurrency: 'EUR', shopExponent: 2 };
  order = {
    ...order,
    currency: 'GBP',
    conversions: [
      { ...euro, shopMinor: '500', rate: '0.85444074', minor: '427' },
      { ...euro, shopMinor: '350', rate: '0.85444074', minor: '299' },
    ],
  };
  await refreshPurchase(page);
  await items.getByText('Customization: EUR 5.00 at 0.854441 = GBP 4.27').waitFor();
  await items.getByText('Customization: EUR 3.50 at 0.854441 = GBP 2.99').waitFor();
  // The longest texts still fit a phone.
  await page.setViewportSize({ width: 360, height: 800 });
  for (const [locale, text] of [
    ['es', /^Personalización: 5,00\sEUR al tipo de cambio 0,854441 = 4,27\sGBP$/],
    ['it', /^Personalizzazione: 5,00\sEUR al tasso di cambio 0,854441 = 4,27\sGBP$/],
  ] as const) {
    await page.goto(`${base}/admin/orders/${id}?locale=${locale}`);
    await items.getByText(text).waitFor();
    assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 360, locale);
  }
});

test('the production sheet names a product without variants and keeps several variant names apart', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const current = view();
  const line = required(current.lines[0]);
  const group = required(current.groups[0]);
  line.variantTitle = 'Black / M';
  current.lines.push(
    { ...line, orderLineId: 'line2', variantId: '12', variantTitle: 'Black / L' },
    { ...line, orderLineId: 'line3', variantId: '13', variantTitle: 'White / M' },
  );
  group.variants.push({ variantId: '12', quantity: 2 }, { variantId: '13', quantity: 2 });
  // The white garment has its own photo, so each preview says which variants it shows.
  group.geometry = readGeometry({
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'black', width: 100, height: 100 },
        variantImages: [{ variantId: '13', image: { revisionId: 'white', width: 100, height: 100 } }],
        placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.5, height: 0.5 } }],
      },
    ],
    steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5 }],
  });
  group.imageUrls = { black: 'https://private.example/black.png', white: 'https://private.example/white.png' };
  // Shopify gives a product without variants no variant title.
  current.lines.push({ ...line, orderLineId: 'line4', productId: '222', title: 'Plain mug', variantTitle: null });
  current.groups.push({ ...group, index: 1, productId: '222', variants: [{ variantId: '11', quantity: 2 }] });
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route('https://private.example/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4IycHAALyARlzRAvLAAAAAElFTkSuQmCC',
        'base64',
      ),
    }),
  );
  // The worksheet is a raster image, so the text is observed where it is drawn.
  await page.addInitScript(() => {
    const drawn: string[] = [];
    Object.assign(window, { drawn });
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      drawn.push(args[0]);
      fillText.apply(this, args);
    };
  });
  await page.goto(`${base}/admin/orders/${id}`);
  // The page action lives in Shopify's title bar; dispatch its declared command on the dialog it targets.
  await exportActions(page)
    .filter({ hasText: 'Production sheet' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) =>
      (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
    );
  await page.getByRole('button', { name: 'Download PDF', exact: true }).waitFor();
  const drawn = await page.evaluate(() => (window as unknown as { drawn: string[] }).drawn);

  const rows = (from: number) => drawn.slice(drawn.indexOf('Product variant', from) + 2);
  const mugRows = rows(drawn.indexOf('Plain mug'));
  assert.equal(mugRows[0], 'Plain mug', 'the row of a product without variants is named, not left empty');
  assert.deepEqual(
    drawn.filter((text) => text.includes('Black / M') && text.includes('Black / L')),
    ['Black / M · Black / L'],
  );
});

test('an unpaid order’s notice leaves the production sheet’s facts in view', { timeout: 20000 }, async (t) => {
  const { page, base } = await fixture(t);
  const current = view();
  current.firstPaidAt = null;
  current.financialStatus = 'PENDING';
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/admin/orders/${id}`);
  await exportActions(page)
    .filter({ hasText: 'Production sheet' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) =>
      (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
    );
  await page.getByText('Hold: check payment and refund records in Shopify', { exact: true }).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const [panel, content] = await page
      .locator('.production-sheet-details')
      .evaluate((details) => [details.clientWidth, details.scrollWidth]);
    assert.ok(required(content) <= required(panel), `${content} in ${panel} at ${width}`);
  }
});

test('refunded items are marked and left out of what is still to make, on the order page and the production sheet', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const current = view();
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const line = required(current.lines[0]);
  const group = required(current.groups[0]);
  const placement = required(group.placements[0]);
  current.lines = [
    { ...line, quantity: 3, refundedQuantity: 1 },
    { ...line, orderLineId: 'line2', variantId: '12', variantTitle: 'Blue / L', refundedQuantity: 2 },
    { ...line, orderLineId: 'line3', productId: '222', title: 'Plain mug', variantTitle: null, refundedQuantity: 2 },
  ];
  group.variants = [
    { variantId: '11', quantity: 3, refundedQuantity: 1 },
    { variantId: '12', quantity: 2, refundedQuantity: 2 },
  ];
  // One logo, twice as wide as high, on both sides; only the back has a print size in proportion to it.
  group.placements = ['front', 'back'].map((side) => ({
    ...placement,
    id: side,
    currentAssetId: asset,
    currentExpiresAt: expiresAt,
  }));
  const geometry = readGeometry({
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'photo', width: 100, height: 100 },
        variantImages: [],
        placements: ['front', 'back'].map((side) => ({
          id: side,
          rect: { centerX: 0.5, centerY: 0.5, width: 0.5, height: 0.5 },
        })),
      },
    ],
    steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } }],
  });
  group.geometry = geometry;
  group.presentation = {
    version: 'm5-presentation-v1',
    labels: { placements: { front: 'Chest', back: 'Back' } },
  } as typeof group.presentation;
  group.imageUrls = { photo: 'https://private.example/photo.png' };
  current.groups.push({
    ...group,
    index: 1,
    productId: '222',
    // The mug's image was never measured: its sheet says why it names no size.
    geometry: { ...geometry, steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5 }] },
    variants: [{ variantId: '11', quantity: 2, refundedQuantity: 2 }],
  });
  const photo = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4IycHAALyARlzRAvLAAAAAElFTkSuQmCC',
    'base64',
  );
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/preview`, (route) =>
    route.fulfill({ json: { url: 'https://private.example/logo.png', expiresAt, aspectRatio: 2 } }),
  );
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?metadata=1`, (route) =>
    route.fulfill({
      json: {
        url: 'https://private.example/logo.png',
        expiresAt,
        sha256: createHash('sha256').update(photo).digest('hex'),
        byteLength: photo.byteLength,
        contentType: 'image/png',
      },
    }),
  );
  await page.route('https://private.example/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: photo, headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await page.addInitScript(() => {
    const drawn: string[] = [];
    Object.assign(window, { drawn });
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      drawn.push(args[0]);
      fillText.apply(this, args);
    };
  });
  await page.goto(`${base}/admin/orders/${id}`);
  const items = page.locator('.purchase-items');
  await items.getByText('1 refunded or removed · 2 left to make', { exact: true }).waitFor();
  assert.equal(await items.getByText('Refunded or removed: don’t make', { exact: true }).count(), 2);
  await page.getByText('2 left to make', { exact: true }).filter({ visible: true }).first().waitFor();
  assert.match(await items.innerText(), /135\.00/, 'the paid amount stays that of the ordered quantity');
  const shirt = page.getByRole('region', { name: 'Purchased shirt customization', exact: true });
  await shirt.getByText('Blue / M × 2 (1 refunded or removed) · Blue / L × 0 (2 refunded or removed)').waitFor();
  assert.equal(await shirt.getByText('Refunded or removed: don’t make').count(), 0);
  await page
    .getByRole('region', { name: 'Plain mug customization', exact: true })
    .getByText('Refunded or removed: don’t make', { exact: true })
    .waitFor();

  const open = (text: string) =>
    exportActions(page)
      .filter({ hasText: text })
      .evaluate((button: HTMLElementTagNameMap['s-button']) =>
        (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
      );
  await open('Production sheet');
  const pdf = page.getByRole('button', { name: 'Download PDF', exact: true });
  await pdf.waitFor();
  const drawn = await page.evaluate(() => (window as unknown as { drawn: string[] }).drawn);
  const row = (name: string) => drawn.slice(drawn.indexOf(name), drawn.indexOf(name) + 3);
  assert.deepEqual(row('Blue / M'), ['Blue / M', '2', '1 refunded or removed']);
  assert.deepEqual(row('Blue / L'), ['Blue / L', '0', '2 refunded or removed']);
  assert.equal(drawn[drawn.indexOf('Design total') + 1], '2');
  assert.equal(drawn.filter((text) => text === 'Refunded or removed: don’t make').length, 1, 'only on the mug');
  assert.ok(drawn.includes('Print area: max. 100 × 100 mm'));
  assert.ok(drawn.includes('Artwork size: 100 × 50 mm'));
  assert.ok(drawn.includes('Plain mug'));
  assert.equal(drawn.filter((text) => /\d mm$/.test(text)).length, 4, 'two sizes on each side of the shirt only');
  const unmeasured = drawn.filter((text) => text === 'No size: the photo wasn’t measured').length;
  assert.equal(unmeasured, 2, 'on each side of the mug only');
  await page.keyboard.press('Escape');

  // One file for both sides, named after both; the payment status is in the merchant's words.
  await open('Download artwork');
  const zip = page.locator('s-modal[heading="Download artwork"]').getByRole('button', { name: 'Download ZIP' });
  await zip.waitFor();
  const downloaded = page.waitForEvent('download');
  await zip.click();
  // The archive stores its files uncompressed, so names and the README are readable as they are.
  const archive = (await readFile(await (await downloaded).path())).toString('utf8');
  assert.ok(archive.includes('01-Purchased shirt/P1-Chest + P2-Back.png'));
  assert.ok(archive.includes(' · Pending'));
  assert.ok(!archive.includes('PENDING'));
});

test('an edited order asks for a new sheet with Shopify’s counts; without them it shows no number and makes no sheet', {
  timeout: 30000,
}, async (t) => {
  const { page, base, orders } = await openExports(t, 1);
  const order = required(orders[0]);
  const count = (quantity: number) => {
    order.lines = order.lines.map((line) => ({ ...line, quantity }));
    for (const group of order.groups) group.variants = group.variants.map((variant) => ({ ...variant, quantity }));
  };
  count(6);
  Object.assign(order, { financialStatus: 'PAID', orderEditedAt: '2026-10-21T10:00:00.000Z' });
  await page.addInitScript(() => {
    const drawn: string[] = [];
    Object.assign(window, { drawn });
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      drawn.push(args[0]);
      fillText.apply(this, args);
    };
  });
  await page.goto(`${base}/admin/orders/${id}`);
  const banner = page.locator('s-banner[heading="Order edited Oct 21, 2026"]');
  await banner.getByText('Print a new production sheet.', { exact: true }).waitFor();
  assert.equal(await page.locator('s-banner[heading="Order needs review"]').count(), 0);
  await page.getByText(/× 6/).first().waitFor();

  const sheet = page.locator('s-modal[heading="Production sheet"]');
  const open = () =>
    exportActions(page)
      .filter({ hasText: 'Production sheet' })
      .evaluate((button: HTMLElementTagNameMap['s-button']) =>
        (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
      );
  await open();
  await sheet.getByRole('button', { name: 'Download PDF', exact: true }).waitFor();
  const drawn = await page.evaluate(() => (window as unknown as { drawn: string[] }).drawn);
  const pages = drawn.filter((text) => /Page \d/.test(text)).length;
  assert.ok(pages >= order.groups.length);
  assert.equal(drawn.filter((text) => text === 'Order edited Oct 21, 2026').length, pages, 'on every page');
  await page.keyboard.press('Escape');

  count(10);
  Object.assign(order, { orderEditedAt: null, quantitiesUnread: true });
  await page.reload();
  const unread = page.locator('s-banner[heading="Couldn’t read this order from Shopify"]');
  await unread.getByRole('button', { name: 'Try again', exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('s-page').innerText(), /× ?10|\b\d+ items/);
  await open();
  await sheet.getByText('Couldn’t read this order from Shopify. Try again.', { exact: true }).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Download PDF', exact: true }).count(), 0);
  assert.doesNotMatch(await sheet.innerText(), /\b\d+ items/);
  await page.keyboard.press('Escape');

  count(5);
  order.orderEditedAt = '2026-10-23T10:00:00.000Z';
  delete order.quantitiesUnread;
  await unread.getByRole('button', { name: 'Try again', exact: true }).click();
  await page.locator('s-banner[heading="Order edited Oct 23, 2026"]').waitFor();
  assert.equal(await unread.count(), 0);
  await page.getByText(/× 5/).first().waitFor();
});

/** Every page of the sheet's PDF is one picture. */
const pdfPages = (pdf: Buffer) => pdf.toString('latin1').match(/\/Subtype \/Image/g)?.length;
/** Orders ready to export, over storage whose links end as in production: logos after five minutes, photos after one. */
async function openExports(t: TestContext, count: number) {
  const { page, base } = await fixture(t);
  await page.clock.install();
  let skipped = 0;
  const now = () => Date.now() + skipped;
  const until = (ms: number) => new Date(now() + ms).toISOString();
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4IycHAALyARlzRAvLAAAAAElFTkSuQmCC',
    'base64',
  );
  const orders = Array.from({ length: count }, (_, order): PurchaseView => {
    const base = view('READY');
    const line = required(base.lines[0]);
    const group = required(base.groups[0]);
    const design = (index: number, productId: string) => ({
      ...group,
      index,
      productId,
      payloadExpiresAt: until(14 * 86400000),
      placements: group.placements.map((placement) => ({
        ...placement,
        currentAssetId: asset,
        currentExpiresAt: until(7 * 86400000),
      })),
      geometry: readGeometry({
        version: 'm5-geometry-v1',
        views: [
          {
            id: 'front',
            image: { revisionId: `photo-${productId}`, width: 100, height: 100 },
            variantImages: [],
            placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.5, height: 0.5 } }],
          },
        ],
        steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5 }],
      }),
    });
    return {
      ...base,
      purchaseId: order ? `${id.slice(0, -2)}${String(order).padStart(2, '0')}` : id,
      orderId: `gid://shopify/Order/${1001 + order}`,
      orderName: `#${1001 + order}`,
      lines: [line, { ...line, orderLineId: 'line2', productId: '222', title: 'Plain mug' }],
      groups: [design(0, '111'), design(1, '222')],
    };
  });
  const storage = {
    logoReads: 0,
    /** Runs before each logo link is given out. */
    beforeLogo: async () => {},
    denied: false,
  };
  const advance = async (ms: number) => {
    skipped += ms;
    await page.clock.fastForward(ms);
  };
  /** Moves the time of day during a request, without firing the timer that limits that request. */
  const delay = async (ms: number) => {
    skipped += ms;
    await page.clock.setSystemTime(now());
  };
  await page.route(`${base}/api/admin/billing`, (r) => r.fulfill({ json: { productionTools: true, logoLater: true } }));
  await page.route(`${base}/api/purchases/v1?**`, (r) =>
    r.fulfill({ json: { version: 'm8-purchase-list-v1', items: orders, nextCursor: null } }),
  );
  for (const order of orders) {
    const path = `**/api/purchases/v1/${order.purchaseId}`;
    await page.route(path, (r) => {
      if (storage.denied) return r.fulfill({ status: 403, json: { error: 'DENIED' } });
      // Every read signs new photo links.
      const photos = (productId: string) => ({
        [`photo-${productId}`]: `https://private.example/photo-${productId}.png?end=${now() + 60000}`,
      });
      return r.fulfill({
        json: { ...order, groups: order.groups.map((group) => ({ ...group, imageUrls: photos(group.productId) })) },
      });
    });
    await page.route(`${path}/artwork/*/preview`, async (r) => {
      storage.logoReads++;
      await storage.beforeLogo();
      const end = now() + 300000;
      // Each link has its own signature.
      const url = `https://private.example/logo.png?end=${end}&read=${storage.logoReads}`;
      return r.fulfill({ json: { url, expiresAt: new Date(end).toISOString(), aspectRatio: 1 } });
    });
    await page.route(`${path}/artwork/*/download?metadata=1`, (r) =>
      r.fulfill({
        json: {
          url: `https://private.example/logo.png?end=${now() + 300000}`,
          expiresAt: until(300000),
          sha256: createHash('sha256').update(image).digest('hex'),
          byteLength: image.byteLength,
          contentType: 'image/png',
        },
      }),
    );
  }
  await page.route('https://private.example/**', (r) =>
    now() < Number(new URL(r.request().url()).searchParams.get('end'))
      ? r.fulfill({ contentType: 'image/png', body: image, headers: { 'Access-Control-Allow-Origin': '*' } })
      : r.fulfill({ status: 403, headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await page.addInitScript(() => {
    const pages = new Set<string>();
    Object.assign(window, { pages });
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      const url = create(source);
      if (source instanceof Blob && source.type === 'image/png') pages.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      pages.delete(url);
      revoke(url);
    };
  });
  return {
    page,
    base,
    orders,
    storage,
    advance,
    delay,
    /** Opens an order page's export window, as Shopify's title bar would. */
    open: (action: string) =>
      exportActions(page)
        .filter({ hasText: action })
        .evaluate((button: HTMLElementTagNameMap['s-button']) =>
          (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
        ),
    pdf: page.getByRole('button', { name: 'Download PDF', exact: true }),
    /** Page pictures the browser still holds. */
    held: () => page.evaluate(() => (window as unknown as { pages: Set<string> }).pages.size),
    download: async (name: string) => {
      const downloaded = page.waitForEvent('download', { timeout: 30000 });
      await page.getByRole('button', { name, exact: true }).click();
      return readFile(await (await downloaded).path());
    },
  };
}

test('a finished production sheet stays until the window closes, past the end of the logo links', {
  timeout: 40000,
}, async (t) => {
  const { page, base, orders, storage, advance, open, pdf, held, download } = await openExports(t, 1);
  await page.goto(`${base}/admin/orders/${id}`);
  const close = async () => {
    await page.keyboard.press('Escape');
    await pdf.waitFor({ state: 'hidden' });
  };
  await open('Production sheet');
  await pdf.waitFor();
  const reads = storage.logoReads;
  assert.equal(await held(), 2, 'one page for each design');
  await advance(30 * 60000);
  assert.equal(pdfPages(await download('Download PDF')), 2);
  assert.equal(storage.logoReads, reads, 'no logo is read again');
  await close();
  assert.equal(await held(), 0);

  // Opened again, the sheet is made afresh; a logo replaced meanwhile refuses the download.
  await open('Production sheet');
  await pdf.waitFor();
  assert.ok(storage.logoReads > reads);
  const placement = required(required(orders[0]?.groups[0]).placements[0]);
  const asset = placement.currentAssetId;
  placement.currentAssetId = '1829a06c-e8c5-40aa-9167-4fb47e443231';
  await pdf.click();
  await page.getByText('The order changed.', { exact: false }).filter({ visible: true }).waitFor();
  assert.equal(await held(), 0);
  placement.currentAssetId = asset;

  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await pdf.waitFor();
  // The real deletion date of a logo still clears the sheet.
  await advance(8 * 86400000);
  await page.getByText('Artwork access expired. Retry to prepare a fresh sheet.', { exact: true }).waitFor();
  assert.equal(await held(), 0);
});

test('a finished artwork ZIP stays past the end of its file links', { timeout: 20000 }, async (t) => {
  const { page, base, advance, open, download } = await openExports(t, 1);
  await page.goto(`${base}/admin/orders/${id}`);
  await open('Download artwork');
  await page.getByRole('button', { name: 'Download ZIP', exact: true }).waitFor();
  await advance(30 * 60000);
  assert.ok((await download('Download ZIP')).toString('utf8').includes('.png'));
});

test('losing access before the download clears the finished production sheet', { timeout: 20000 }, async (t) => {
  const { page, base, storage, open, pdf, held } = await openExports(t, 1);
  await page.goto(`${base}/admin/orders/${id}`);
  await open('Production sheet');
  await pdf.waitFor();
  storage.denied = true;
  await pdf.click();
  await pdf.waitFor({ state: 'hidden' });
  assert.equal(await held(), 0);
});

for (const [kind, action, expired] of [
  ['batch of production sheets', 'Production sheets', 'Artwork access expired. Prepare the sheets again.'],
  ['artwork ZIP', 'Download artwork', 'Artwork access expired. Prepare the files again.'],
] as const) {
  const prepare = async (page: Page, base: string) => {
    await page.goto(`${base}/admin/orders`);
    await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
    await page.getByRole('button', { name: action, exact: true }).press('Enter');
    const ready = page.getByRole('button', { name: /^Download (PDF|ZIP)$/ });
    await ready.waitFor();
    return ready;
  };
  for (const first of ['design', 'logo'] as const)
    test(`the deletion date of a ${first} clears a finished ${kind}`, { timeout: 40000 }, async (t) => {
      const { page, base, orders, advance, held } = await openExports(t, 2);
      const group = required(orders[1]?.groups[0]);
      const soon = new Date(Date.now() + 2 * 86400000).toISOString();
      if (first === 'design') group.payloadExpiresAt = soon;
      else required(group.placements[0]).currentExpiresAt = soon;
      const ready = await prepare(page, base);
      await advance(86400000);
      assert.ok(await ready.isVisible(), 'kept until that date');
      await advance(86400000);
      await page.getByText(expired, { exact: true }).waitFor();
      assert.equal(await ready.isVisible(), false);
      assert.equal(await held(), 0);
    });

  test(`losing access before the download clears a finished ${kind}`, { timeout: 40000 }, async (t) => {
    const { page, base, storage, held } = await openExports(t, 2);
    const ready = await prepare(page, base);
    let downloads = 0;
    page.on('download', () => downloads++);
    storage.denied = true;
    await ready.click();
    await ready.waitFor({ state: 'hidden' });
    assert.equal(await held(), 0);
    assert.equal(downloads, 0);
  });
}

test('slow logos leave the garment photos of later designs on the production sheet', { timeout: 20000 }, async (t) => {
  const { page, base, storage, delay, open, pdf } = await openExports(t, 1);
  storage.beforeLogo = () => delay(61000);
  await page.goto(`${base}/admin/orders/${id}`);
  await open('Production sheet');
  await pdf.waitFor();
});

test('sheets for 20 orders finish after a slow preparation and stay for 30 minutes; a changed order is named', {
  timeout: 60000,
}, async (t) => {
  const { page, base, orders, storage, advance, delay, pdf, held, download } = await openExports(t, 20);
  for (const order of orders) {
    order.lines.pop();
    order.groups.pop();
  }
  // Six minutes go by while the tenth order is prepared: the first logo links have ended by then.
  storage.beforeLogo = async () => {
    if (storage.logoReads === 10) await delay(6 * 60000);
  };
  await page.goto(`${base}/admin/orders`);
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
  await page.getByRole('button', { name: 'Production sheets', exact: true }).press('Enter');
  await pdf.waitFor({ timeout: 30000 });
  assert.equal(await held(), 20);
  const reads = storage.logoReads;
  await advance(30 * 60000);
  assert.equal(pdfPages(await download('Download PDF')), 20);
  assert.equal(storage.logoReads, reads, 'no logo is read again');
  await pdf.waitFor();

  required(orders[4]).artworkVersion++;
  await pdf.click();
  await page.getByText('#1005 changed', { exact: false }).filter({ visible: true }).waitFor();
  assert.equal(await held(), 0);
});

test('a fully refunded design without artwork asks for none, and a folded product counts what is left', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const current = view();
  const line = required(current.lines[0]);
  const group = required(current.groups[0]);
  current.lines = ['11', '12', '13', '14'].map((variantId, index) => ({
    ...line,
    orderLineId: `line${index}`,
    variantId,
    quantity: 2,
    ...(index < 2 && { refundedQuantity: 2 }),
  }));
  const [refunded, left] = [current.lines.slice(0, 2), current.lines.slice(2)].map((lines) =>
    lines.map(({ variantId, quantity, refundedQuantity }) => ({
      variantId,
      quantity,
      ...(refundedQuantity && { refundedQuantity }),
    })),
  );
  const missing = group.placements.map((placement) => ({ ...placement, currentAssetId: null, currentExpiresAt: null }));
  current.groups = [
    { ...group, index: 0, variants: required(refunded), placements: missing },
    { ...group, index: 1, variants: required(left), placements: missing },
  ];
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByText('4 variants · 4 items (4 refunded or removed)').first().waitFor();
  assert.equal(await page.locator('.purchase-placement').count(), 2 * missing.length);
  assert.equal(
    await page.locator('.purchase-placement s-badge').count(),
    missing.length,
    'only the design still to be made asks for artwork',
  );
  assert.equal((await page.getByText('Artwork needed', { exact: true }).filter({ visible: true }).count()) > 0, true);

  current.groups = [required(current.groups[0])];
  current.lines = current.lines.slice(0, 2);
  await page.reload();
  await page.getByText('Refunded or removed: don’t make', { exact: true }).first().waitFor();
  assert.equal(
    await page
      .getByText(/artwork needed/i)
      .filter({ visible: true })
      .count(),
    0,
  );
  assert.equal(await page.locator('.purchase-placement s-badge').count(), 0);
});

test('a requested update check says what happens and then what the page shows, never that it succeeded', {
  timeout: 60000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const current = view();
  let requests = 0;
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: current }));
  let pending = true;
  let asked = 0;
  await page.route(`**/api/purchases/v1/${id}/reconcile`, (r) => {
    if (r.request().method() === 'GET') {
      asked++;
      return r.fulfill({ json: { pending } });
    }
    requests++;
    assert.deepEqual(r.request().postDataJSON(), {});
    return r.fulfill({ status: 202, json: current });
  });
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByText('USD 90,071,992,547,409.93', { exact: true }).waitFor();
  const refreshed = page.getByText(
    'This page was refreshed with what Insignia has for this order now. A change made in Shopify can take a few minutes to appear, so check again if it is missing.',
    { exact: true },
  );
  const noSuccessClaim = async () =>
    assert.doesNotMatch(
      await page.locator('s-page').innerText(),
      /check (is )?(finished|done|complete)|latest details/i,
    );
  // A failed read ends the wait as well: nothing new was read.
  pending = false;
  await orderAction(page, 'Check order updates in Shopify');
  await refreshed.waitFor({ timeout: 15000 });
  await noSuccessClaim();
  assert.equal(await orderBadges(page).filter({ hasText: 'Canceled' }).count(), 0);
  pending = true;
  await orderAction(page, 'Check order updates in Shopify');
  await page
    .getByText(
      'Checking Shopify for updates to this order. This usually takes less than a minute, and the page then updates by itself.',
      { exact: true },
    )
    .waitFor();
  assert.equal(requests, 2);
  assert.equal(await page.getByRole('button', { name: 'Try again', exact: true }).count(), 0);
  await page.waitForResponse((r) => r.request().method() === 'GET' && r.url().endsWith('/reconcile'), {
    timeout: 10000,
  });
  assert.equal(await orderBadges(page).filter({ hasText: 'Canceled' }).count(), 0);
  current.cancelledAt = '2026-10-13T00:00:00.000Z';
  // A hidden tab does not ask; it asks at once when it is shown again.
  const hide = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await hide(true);
  await page.waitForTimeout(500);
  const before = asked;
  await page.waitForTimeout(6000);
  assert.equal(asked, before);
  const region = await page.locator('s-banner [role="status"]').filter({ hasText: 'Checking Shopify' }).elementHandle();
  pending = false;
  await hide(false);
  await refreshed.waitFor({ timeout: 10000 });
  await noSuccessClaim();
  await orderBadges(page).filter({ hasText: 'Canceled' }).waitFor();
  assert.equal(await region?.evaluate((node) => node.isConnected), true, 'the live region stays mounted');
  assert.equal(requests, 2);
  // A check that stays pending ends the wait at the time limit, with the same text.
  pending = true;
  await orderAction(page, 'Check order updates in Shopify');
  await page.getByText('Checking Shopify for updates to this order.').waitFor();
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 200_000;
  });
  await refreshed.waitFor({ timeout: 15000 });
});

function historicalView() {
  const original = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const replacement = 'e3e03d15-0be4-44cd-a3cc-98f5474b44fa';
  const current = view('READY');
  const group = required(current.groups[0]);
  group.geometry = {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'frozen', width: 100, height: 100 },
        variantImages: [],
        placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.5, height: 0.5 } }],
      },
    ],
    steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5 }],
  };
  const geometry = readGeometry(group.geometry);
  group.geometry = geometry;
  geometry.views.push({
    id: 'back',
    image: { revisionId: 'frozen-back', width: 100, height: 100 },
    variantImages: [],
    placements: [{ id: 'back', rect: { centerX: 0.5, centerY: 0.5, width: 0.5, height: 0.5 } }],
  });
  group.variants.push({ variantId: '12', quantity: 1 });
  current.lines.push({
    orderLineId: 'line2',
    productId: '111',
    variantId: '12',
    title: 'Purchased shirt',
    variantTitle: 'Red / Large',
    quantity: 1,
    unitPriceMinor: '4500',
  });
  group.placements.push({
    ...required(group.placements[0]),
    id: 'back',
    originalArtwork: { kind: 'deferred', intentId: 'back-later' },
  });
  group.imageUrls = {
    frozen: 'https://private.example/frozen.png',
    'frozen-back': 'https://private.example/frozen-back.png',
  };
  required(group.placements[0]).originalArtwork = { kind: 'revision', revisionId: original };
  required(group.placements[0]).currentAssetId = replacement;
  required(group.placements[0]).currentExpiresAt = new Date(Date.now() + 60000).toISOString();
  return { original, replacement, current, group };
}

test('historical canvas composes the purchased original PNG at its frozen placement and does not substitute a replacement', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const { original, current, group } = historicalView();
  const seen: (string | undefined)[] = [];
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/*/preview`, (route) => {
    assert.equal(route.request().method(), 'GET');
    assert.equal(route.request().headers().authorization, 'Bearer synthetic-purchase-actor');
    seen.push(route.request().url().split('/').at(-2));
    return route.fulfill({
      json: {
        url: route.request().url().includes(`/${original}/`)
          ? 'https://private.example/purchased-original.png'
          : 'https://private.example/current-replacement.png',
        aspectRatio: 1,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    });
  });
  await page.route('https://private.example/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        route.request().url().endsWith('purchased-original.png')
          ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4IycHAALyARlzRAvLAAAAAElFTkSuQmCC'
          : 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
        'base64',
      ),
    }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/admin/orders/${id}`);
  await openPurchasedPreview(page);
  await page.locator('[data-design-ready="true"]').waitFor();
  assert.deepEqual(
    seen.filter((asset) => asset === original),
    [original],
  );
  const canvas = page.getByRole('region', { name: 'Purchased design preview' }).locator('canvas').nth(1);
  const centerColor = async () => {
    const screenshot = await canvas.screenshot();
    return page.evaluate(async (png) => {
      const required = <T,>(value: T | null | undefined): T => {
        if (value === null || value === undefined) throw new Error('Required browser fixture value missing');
        return value;
      };
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const scratch = document.createElement('canvas');
      scratch.width = image.width;
      scratch.height = image.height;
      const context = scratch.getContext('2d');
      required(context).drawImage(image, 0, 0);
      return Array.from(
        required(context).getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data,
      ).slice(0, 3);
    }, screenshot.toString('base64'));
  };
  assert.deepEqual(
    await centerColor(),
    [220, 30, 30],
    'actual canvas paints the verified original inside the purchased placement',
  );
  await page.screenshot({ path: '/tmp/insignia-lean-local-historical-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/insignia-lean-local-historical-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  current.artworkVersion++;
  required(group.placements[0]).currentAssetId = 'e365cfa1-bab9-42e6-b4c2-319baae86e69';
  const refreshedOriginal = page.waitForResponse((response) => response.url().endsWith(`/${original}/preview`));
  await refreshPurchase(page);
  // A new artwork version deliberately closes the old scoped modal. Reopen
  // the current design and explicitly select its retained purchased artwork.
  await openPurchasedPreview(page);
  await (await refreshedOriginal).finished();
  await page.locator('[data-design-ready="true"]').waitFor();
  assert.deepEqual(
    seen.filter((asset) => asset === original),
    [original, original],
  );
  assert.deepEqual(await centerColor(), [220, 30, 30]);
  const backImage = page.waitForResponse('https://private.example/frozen-back.png');
  await page.getByRole('combobox', { name: 'View', exact: true }).selectOption('back');
  await (await backImage).finished();
  await page.locator('[data-design-ready="true"]').waitFor();
  assert.notDeepEqual(
    await centerColor(),
    [220, 30, 30],
    'another purchased view must not keep the previous placement artwork',
  );
  const frontOriginal = page.waitForResponse((response) => response.url().endsWith(`/${original}/preview`));
  await page.getByRole('combobox', { name: 'View', exact: true }).selectOption('front');
  await (await frontOriginal).finished();
  await page.locator('[data-design-ready="true"]').waitFor();
  const variantOriginal = page.waitForResponse((response) => response.url().endsWith(`/${original}/preview`));
  await page.getByRole('combobox', { name: 'Variant', exact: true }).selectOption('12');
  await (await variantOriginal).finished();
  await page.locator('[data-design-ready="true"]').waitFor();
  assert.deepEqual(await centerColor(), [220, 30, 30]);
});

test('historical preview never fetches or paints an original when its retained payload expires during access lookup', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  await page.clock.install();
  const { original, current, group } = historicalView();
  group.payloadExpiresAt = new Date(Date.now() + 4000).toISOString();
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const imageRequests: (string | undefined)[] = [];
  page.on('request', (request) => {
    if (/https:\/\/private\.example\/(?:expired|late)-original\.png$/.test(request.url()))
      imageRequests.push(request.url());
  });
  await page.route(`**/api/purchases/v1/${id}`, async (route) => {
    group.payloadExpiresAt = new Date(await page.evaluate(() => Date.now() + 4000)).toISOString();
    return route.fulfill({ json: current });
  });
  await page.route(`**/api/purchases/v1/${id}/artwork/${original}/preview`, async (route) => {
    required(requested)();
    await pending;
    await route.fulfill({
      json: {
        url: 'https://private.example/expired-original.png',
        aspectRatio: 1,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    });
  });
  await page.route('https://private.example/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
        'base64',
      ),
    }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  await openPurchasedPreview(page);
  await started;
  await page.clock.fastForward(5000);
  required(release)();
  await page.getByText('Design details expired', { exact: true }).waitFor();
  assert.deepEqual(
    [...imageRequests],
    [],
    'expiry is checked again before renderer or PNG requests, not cleared only after a transient paint',
  );
  assert.equal(await page.getByRole('region', { name: 'Purchased design preview' }).locator('canvas').count(), 0);
});

test('missing historical originals remain explicit and permission loss clears all private purchase work', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const { original, current } = historicalView();
  let denied = false;
  const seen: (string | undefined)[] = [];
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/*/preview`, (route) => {
    seen.push(route.request().url().split('/').at(-2));
    return route.fulfill({ status: denied ? 403 : 404, json: { error: 'ARTWORK_UNAVAILABLE' } });
  });
  await page.route('https://private.example/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
        'base64',
      ),
    }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  await openPurchasedPreview(page);
  await page
    .getByText('Some artwork from the original order is unavailable in this preview.', { exact: true })
    .waitFor();
  assert.deepEqual(
    seen.filter((asset) => asset === original),
    [original],
  );
  assert.equal(await page.locator('[data-design-ready="true"]').count(), 0);
  denied = true;
  await page.getByRole('button', { name: /^(?:Load preview|Try again)$/ }).click();
  await page
    .getByText('Your Shopify identity or permission could not be verified. Reopen from Shopify Admin.', { exact: true })
    .waitFor();
  assert.equal(await page.locator('canvas').count(), 0);
  assert.equal(await page.getByText('USD 90,071,992,547,409.93', { exact: true }).count(), 0);
  assert.deepEqual(
    seen.filter((asset) => asset === original),
    [original, original],
  );
});

test('a late historical PNG lookup cannot restore a design after a same-version erasure readback', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const { original, current, group } = historicalView();
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delivered: (() => void) | undefined;
  const deliveredResponse = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  let requested: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const imageRequests: (string | undefined)[] = [];
  page.on('request', (request) => {
    if (/https:\/\/private\.example\/(?:expired|late)-original\.png$/.test(request.url()))
      imageRequests.push(request.url());
  });
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${original}/preview`, async (route) => {
    required(requested)();
    await pending;
    await route.fulfill({
      json: {
        url: 'https://private.example/late-original.png',
        aspectRatio: 1,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    });
    required(delivered)();
  });
  await page.goto(`${base}/admin/orders/${id}`);
  await openPurchasedPreview(page);
  await started;
  group.geometry = null;
  const disposed = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith(`/${original}/preview`),
  });
  await refreshPurchase(page);
  assert.ok((await disposed).failure(), 'The scoped consumer aborts its lookup on authoritative refresh');
  await page.getByText('Design preview unavailable', { exact: true }).waitFor();
  required(release)();
  await deliveredResponse; // The stale mock reply settles even though the disposed consumer cannot receive it.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('canvas').count(), 0);
  assert.deepEqual([...imageRequests], []);
});

test('displayed historical artwork clears at its real preview expiry and refresh requires a new scoped read', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const { original, current } = historicalView();
  let lookups = 0;
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${original}/preview`, (route) => {
    lookups++;
    return route.fulfill({
      json: {
        url: 'https://private.example/short-original.png',
        aspectRatio: 1,
        expiresAt: new Date(Date.now() + 1500).toISOString(),
      },
    });
  });
  await page.route('https://private.example/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
        'base64',
      ),
    }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  await openPurchasedPreview(page);
  await page.locator('[data-design-ready="true"]').waitFor();
  await page.getByText('Preview access expired. Load the preview again to continue.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Purchased design preview' }).locator('canvas').count(), 0);
  assert.equal(lookups, 1);
  await page.getByRole('button', { name: /^(?:Load preview|Try again)$/ }).click();
  await page.locator('[data-design-ready="true"]').waitFor();
  assert.equal(lookups, 2);
});

test('orders table queries every matching record for artwork triage and opens the exact purchase', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const readyId = 'ae39ae2a-8a58-4d3a-ae40-42dcdf0e91c7';
  const outsideFirstPage = 'fe39ae2a-8a58-4d3a-ae40-42dcdf0e91c7';
  const erasedId = 'be39ae2a-8a58-4d3a-ae40-42dcdf0e91c7';
  const complete = view('READY');
  const readyAsset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const readyExpiry = new Date(Date.now() + 86400000).toISOString();
  const readyPlacement = required(required(complete.groups[0]).placements[0]);
  readyPlacement.currentAssetId = readyAsset;
  readyPlacement.currentExpiresAt = readyExpiry;
  complete.artworkVersion = 1;
  complete.artworkEvents = [
    {
      eventId: 'ready-attachment',
      version: 1,
      kind: 'ATTACH',
      groupIndex: 0,
      placementId: 'front',
      assetId: readyAsset,
      expiresAt: readyExpiry,
      erasedAt: null,
    },
  ];
  const requests: URLSearchParams[] = [];
  await page.route('**/api/purchases/v1?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    requests.push(query);
    const needed = query.get('artwork') === 'needed';
    return route.fulfill({
      json: {
        version: 'm8-purchase-list-v1',
        items: needed
          ? [
              { ...view(), orderName: '#1001' },
              { ...view(), purchaseId: outsideFirstPage, orderId: 'gid://shopify/Order/3', orderName: '#1003' },
            ]
          : query.get('artwork') === 'unavailable'
            ? [{ ...view('ERASED'), purchaseId: erasedId, orderId: 'gid://shopify/Order/4', orderName: '#1004' }]
            : [
                { ...view(), orderName: '#1001' },
                { ...complete, purchaseId: readyId, orderId: 'gid://shopify/Order/2', orderName: '#1002' },
                { ...view('ERASED'), purchaseId: erasedId, orderId: 'gid://shopify/Order/4', orderName: '#1004' },
              ],
        nextCursor: needed ? null : readyId,
      },
    });
  });
  await page.goto(`${base}/admin/orders`);
  const first = page.getByRole('link', { name: '#1001', exact: true });
  await first.waitFor();
  const statusOf = (name: string) =>
    page
      .locator('s-table-row, tr')
      .filter({ has: page.getByRole('link', { name, exact: true }) })
      .locator('s-badge');
  // #816: an erased order is "Artwork unavailable", never "Artwork needed"; collectable work keeps its status.
  await statusOf('#1004')
    .filter({ hasText: /^Artwork unavailable$/ })
    .waitFor();
  assert.equal(
    await statusOf('#1004')
      .filter({ hasText: /^Artwork needed$/ })
      .count(),
    0,
  );
  await statusOf('#1001')
    .filter({ hasText: /^Artwork needed$/ })
    .waitFor();
  await statusOf('#1002')
    .filter({ hasText: /^Artwork complete$/ })
    .waitFor();
  // Exporting only erased orders cannot succeed, so the selection offers no export.
  const exportChips = page.locator('.orders-export-action > button.admin-action-chip');
  const selectOrder = (purchaseId: string) =>
    page.locator(`s-checkbox#select-order-${purchaseId}`).evaluate((checkbox: HTMLElementTagNameMap['s-checkbox']) => {
      checkbox.checked = !checkbox.checked;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    });
  await selectOrder(erasedId);
  await exportChips.first().waitFor();
  assert.deepEqual(
    await exportChips.evaluateAll((chips) => chips.map((chip) => (chip as HTMLButtonElement).disabled)),
    [true, true],
  );
  // A selection that includes collectable work keeps them; each export reports the erased order itself.
  await selectOrder(id);
  assert.deepEqual(
    await exportChips.evaluateAll((chips) => chips.map((chip) => (chip as HTMLButtonElement).disabled)),
    [false, false],
  );
  await selectOrder(erasedId);
  await selectOrder(id);
  const destination = new URL(required(await first.getAttribute('href')), base);
  assert.equal(destination.origin, base);
  assert.equal(destination.pathname, `/admin/orders/${id}`);
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page
    .locator('s-choice-list[name="orders-artwork-status"]')
    .locator('label.choice')
    .filter({ hasText: 'Artwork needed' })
    .click();
  await page.getByRole('link', { name: '#1003', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: '#1002', exact: true }).count(), 0);
  assert.equal(requests.at(-1)?.get('artwork'), 'needed', 'Filtering is a whole-dataset authenticated server query');
  assert.equal(requests.at(-1)?.get('limit'), '20');
  await page.screenshot({ path: '/tmp/insignia-canonical-orders-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await first.isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: '/tmp/insignia-canonical-orders-mobile.png', fullPage: true });
  await page.getByRole('button', { name: 'Filter orders', exact: true }).click();
  await page
    .locator('s-choice-list[name="orders-artwork-status"]')
    .locator('label.choice')
    .filter({ hasText: /^All$/ })
    .click();
  await page.getByRole('link', { name: '#1002', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: '#1003', exact: true }).count(), 0);
  assert.equal(requests.at(-1)?.has('artwork'), false);
  await page.getByRole('button', { name: 'Filter orders', exact: true }).click();
  await page
    .locator('s-choice-list[name="orders-artwork-status"]')
    .locator('label.choice')
    .filter({ hasText: 'Artwork unavailable' })
    .click();
  await page.getByRole('link', { name: '#1004', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: '#1001', exact: true }).count(), 0);
  assert.equal(requests.at(-1)?.get('artwork'), 'unavailable');
});

test('the orders list shows Shopify’s shipping status, in a column staff can hide (#1306)', {
  timeout: 40000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const words = {
    FULFILLED: 'Fulfilled',
    FULFILLMENT_NOT_REQUIRED: 'Not required',
    IN_PROGRESS: 'In progress',
    ON_HOLD: 'On hold',
    OPEN: 'Open',
    PARTIALLY_FULFILLED: 'Partially fulfilled',
    PENDING_FULFILLMENT: 'Pending fulfillment',
    REQUEST_DECLINED: 'Request declined',
    RESTOCKED: 'Restocked',
    SCHEDULED: 'Scheduled',
    UNFULFILLED: 'Unfulfilled',
  } as const;
  const statuses = [...(Object.keys(words) as (keyof typeof words)[]), undefined];
  await page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({
      json: {
        version: 'm8-purchase-list-v1',
        items: statuses.map((fulfillmentStatus, n) => ({
          ...view(),
          purchaseId: `${id.slice(0, -2)}${20 + n}`,
          orderId: `gid://shopify/Order/${n + 1}`,
          orderName: `#${1001 + n}`,
          ...(fulfillmentStatus && { fulfillmentStatus }),
        })),
        nextCursor: null,
      },
    }),
  );
  await page.goto(`${base}/admin/orders`);
  await page.getByRole('link', { name: '#1001', exact: true }).waitFor();
  const cells = page.locator('td[data-column="fulfillment"]:visible');
  // Without an answer the cell is empty: no badge and no word.
  assert.deepEqual(await cells.allInnerTexts(), [...Object.values(words), '']);
  assert.equal(await cells.locator('s-badge').count(), statuses.length - 1);
  // On a phone it leaves its place to the artwork status, and offers no switch for a column that isn't there.
  await page.setViewportSize({ width: 390, height: 844 });
  await cells.first().waitFor({ state: 'hidden' });
  assert.equal(await page.locator('th[data-column="fulfillment"]:visible').count(), 0);
  assert.equal(await page.locator('td[data-column="artwork"]:visible').count(), statuses.length);
  await page.getByRole('button', { name: 'Display options', exact: true }).click();
  await page.getByRole('button', { name: 'Hide Artwork status', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Hide Fulfillment status', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 844 });
  await cells.first().waitFor();
  await page.getByRole('button', { name: 'Display options', exact: true }).click();
  await page.getByRole('button', { name: 'Hide Fulfillment status', exact: true }).click();
  await cells.first().waitFor({ state: 'hidden' });
});

test('orders with no match keep the search and filters; clearing them restores the list', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const requests: URLSearchParams[] = [];
  let fail = false;
  let held: Promise<void> | undefined;
  await page.route('**/api/purchases/v1?*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    requests.push(query);
    if (fail) return route.fulfill({ status: 503, json: { error: 'Synthetic outage' } });
    await held;
    const matches = !['q', 'artwork', 'createdFrom', 'createdBefore'].some((key) => query.has(key));
    return route.fulfill({
      json: {
        version: 'm8-purchase-list-v1',
        items: matches ? [{ ...view(), orderName: '#1001' }] : [],
        nextCursor: null,
      },
    });
  });
  const order = page.getByRole('link', { name: '#1001', exact: true });
  const search = page.getByRole('searchbox', { name: 'Search orders', exact: true });
  const noMatch = page.getByText('No orders found', { exact: true });
  const firstRun = page.getByText('No customized orders yet', { exact: true });
  const clear = page.getByRole('button', { name: 'Clear filters', exact: true });
  const unfiltered = () => {
    for (const key of ['q', 'artwork', 'createdFrom', 'createdBefore']) {
      assert.equal(requests.at(-1)?.has(key), false, `the request still sends ${key}`);
      assert.equal(new URL(page.url()).searchParams.has(key), false, `the address still keeps ${key}`);
    }
  };

  await page.goto(`${base}/admin/orders`);
  await order.waitFor();
  await search.fill('absent');
  await noMatch.waitFor();
  assert.equal(await firstRun.count(), 0);
  assert.equal(await search.inputValue(), 'absent');
  await clear.click();
  await order.waitFor();
  assert.equal(await search.inputValue(), '');
  assert.ok(await search.evaluate((element) => element.matches(':focus')), 'focus returns to the search');
  unfiltered();

  // Deleting the search by hand keeps the field mounted while the unfiltered read is pending.
  await search.fill('absent');
  await noMatch.waitFor();
  let release = () => {};
  held = new Promise((resolve) => (release = resolve));
  await search.fill('');
  assert.equal(await firstRun.count(), 0);
  assert.ok(await search.evaluate((element) => element.matches(':focus')));
  release();
  await order.waitFor();

  await page.goto(`${base}/admin/orders?q=absent&artwork=needed&createdFrom=2026-10-01T00%3A00%3A00Z`);
  await noMatch.waitFor();
  assert.equal(await firstRun.count(), 0);
  await clear.click();
  await order.waitFor();
  unfiltered();

  fail = true;
  await search.fill('absent');
  await page.getByText("Couldn't load orders", { exact: true }).waitFor();
  fail = false;
  await clear.click();
  await order.waitFor();
  unfiltered();
});

test('a shop without customized orders keeps the first-run empty state', { timeout: 20000 }, async (t) => {
  const { page, base } = await fixture(t);
  await page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [], nextCursor: null } }),
  );
  await page.goto(`${base}/admin/orders?sort=date-asc`);
  await page.getByText('No customized orders yet', { exact: true }).waitFor();
  assert.equal(await page.getByRole('searchbox').count(), 0);
  assert.equal(await page.getByText('No orders found', { exact: true }).count(), 0);
});

test('order detail titles the page with the order name under an Orders breadcrumb, never Orders / Orders', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const named = view();
  named.orderName = '#1003';
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/purchases/v1/${id}`, async (r) => {
    await gate;
    return r.fulfill({ json: named });
  });
  await page.goto(`${base}/admin/orders/${id}`);
  const shellPage = page.locator('s-page');
  const breadcrumb = page.locator('s-page > s-link[slot="breadcrumb-actions"]');
  await shellPage.waitFor({ state: 'attached' });
  // Before the order loads there is no order name yet: a plain Orders title, and no breadcrumb repeating it.
  assert.equal(await shellPage.getAttribute('heading'), 'Orders');
  assert.equal(await breadcrumb.count(), 0, 'a loading order page never reads "Orders / Orders"');
  release();
  await page.getByText('Payment information', { exact: true }).waitFor();
  assert.equal(await shellPage.getAttribute('heading'), '#1003');
  assert.equal((await breadcrumb.innerText()).trim(), 'Orders');
  assert.equal(await breadcrumb.getAttribute('href'), '/admin/orders');
});

test('order detail without a Shopify order name falls back to the order reference as its title', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: view() }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByText('Payment information', { exact: true }).waitFor();
  assert.equal(await page.locator('s-page').getAttribute('heading'), 'Order 1');
  assert.equal((await page.locator('s-page > s-link[slot="breadcrumb-actions"]').innerText()).trim(), 'Orders');
});

test('Download ZIP closes the artwork dialog and confirms the download; a failure keeps it open', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const original = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  const ready = view('READY');
  const current: PurchaseView = {
    ...ready,
    artworkVersion: 1,
    groups: ready.groups.map((g) => ({
      ...g,
      placements: g.placements.map((p) => ({ ...p, currentAssetId: asset, currentExpiresAt: expiresAt })),
    })),
  };
  let unavailable = false;
  await page.addInitScript(() => {
    const toasts: string[] = [];
    Object.assign(window, { toasts });
    Object.assign(window.shopify, { toast: { show: (message: string) => toasts.push(message) } });
  });
  await page.route(`**/api/purchases/v1/${id}`, (r) =>
    unavailable ? r.fulfill({ status: 503, json: { error: 'Unavailable' } }) : r.fulfill({ json: current }),
  );
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?metadata=1`, (r) =>
    r.fulfill({
      json: {
        url: 'https://private.example/original.svg',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        sha256: createHash('sha256').update(original).digest('hex'),
        byteLength: original.byteLength,
        contentType: 'image/svg+xml',
      },
    }),
  );
  await page.route('https://private.example/original.svg', (r) =>
    r.fulfill({ body: original, contentType: 'image/svg+xml', headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  const dialog = page.locator('s-modal[heading="Download artwork"]');
  // Shopify renders page actions outside the iframe; open the declared dialog as its host would.
  const open = () =>
    page
      .locator('s-button[slot="secondary-actions"]')
      .filter({ hasText: 'Download artwork' })
      .evaluate((button: HTMLElementTagNameMap['s-button']) => {
        const target = document.getElementById(button.commandFor);
        if (target?.localName !== 's-modal') throw new Error('Download artwork dialog target is missing');
        (target as HTMLElementTagNameMap['s-modal']).showOverlay();
      });
  await open();
  const zip = dialog.getByRole('button', { name: 'Download ZIP', exact: true });
  await zip.waitFor();
  const downloaded = page.waitForEvent('download');
  await zip.click();
  assert.match((await downloaded).suggestedFilename(), /artwork-v1-.*\.zip$/);
  await page.waitForFunction(() => (window as unknown as { toasts: string[] }).toasts.length > 0);
  assert.deepEqual(await page.evaluate(() => (window as unknown as { toasts: string[] }).toasts), [
    'Artwork downloaded',
  ]);
  await zip.waitFor({ state: 'hidden' });

  // A failed download keeps its dialog open with the existing error and no confirmation.
  await open();
  await zip.waitFor();
  unavailable = true;
  await zip.click();
  await dialog.getByRole('button', { name: 'Try again', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as { toasts: string[] }).toasts.length), 1);
});

test('Orders, Home and the artwork download say what is known of an order that was never matched to its design', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const unmatched: PurchaseView = {
    ...view(),
    orderName: '#1004',
    groups: [],
    lines: [],
    exceptions: ['CHECKOUT_ENFORCEMENT_UNVERIFIED'],
  };
  let current = view();
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [unmatched], nextCursor: null, timeZone: 'UTC' } }),
  );
  await page.goto(`${base}/admin/orders`);
  const badge = (text: string) => page.locator('s-badge').filter({ hasText: new RegExp(`^${text}$`) });
  await badge('Artwork unavailable').first().waitFor();
  await badge('Needs review').first().waitFor();
  assert.equal(await badge('Artwork needed').count(), 0);

  await page.goto(`${base}/admin`);
  const recent = page.locator('li .merchant-home__order-meta');
  await recent.waitFor();
  assert.equal((await recent.innerText()).trim(), 'Oct 12, 2026');
  await badge('Artwork unavailable').waitFor();
  await badge('Needs review').waitFor();

  // The order page read the order before the refusal; the download reads it again.
  await page.goto(`${base}/admin/orders/${id}`);
  await exportActions(page).first().waitFor({ state: 'attached' });
  current = unmatched;
  await exportActions(page)
    .filter({ hasText: 'Download artwork' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) =>
      (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
    );
  const dialog = page.locator('s-modal[heading="Download artwork"]');
  await dialog
    .getByText('Insignia couldn’t match this order to its design. Check the order in Shopify.', { exact: true })
    .waitFor();
  assert.equal(await dialog.getByText('Design details are no longer retained.').count(), 0);
});

test('the whole "Needs review" badge is readable in the orders list in every language', {
  timeout: 60000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const order: PurchaseView = { ...view(), orderName: '#1002', isTest: true, exceptions: ['REVIEW'] };
  await page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [order], nextCursor: null, timeZone: 'UTC' } }),
  );
  for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
    for (const width of [390, 700, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${base}/admin/orders?locale=${locale}`);
      const badge = page.locator('s-badge[data-order-review]');
      await badge.waitFor();
      const cut = await badge.evaluate((element) => {
        const parts = [...(element.shadowRoot?.querySelectorAll<HTMLElement>('*') ?? [])];
        return parts.length === 0 || parts.some((part) => part.scrollWidth > part.clientWidth && part.clientWidth > 0);
      });
      assert.equal(cut, false, `${locale} at ${width}: ${await badge.innerText()}`);
    }
});

test('Orders and Home say that recent orders are still looked for after an installation', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const text = page.getByText('Still looking for recent orders. This can take a few minutes.', { exact: true });
  const list = { version: 'm8-purchase-list-v1', items: [] as PurchaseView[], nextCursor: null, timeZone: 'UTC' };
  let body: object = { ...list, lookingForOrders: true };
  await page.route('**/api/purchases/v1?*', (route) => route.fulfill({ json: body }));
  await page.goto(`${base}/admin/orders`);
  await text.waitFor();
  body = { ...list, items: [view()], lookingForOrders: true };
  await page.reload();
  await text.waitFor();
  await page.goto(`${base}/admin`);
  await text.waitFor();
  body = { ...list, items: [view()] };
  await page.reload();
  await page.locator('li .merchant-home__order-meta').waitFor();
  assert.equal(await text.count(), 0);
});

test('an order that the next read can still match says that it is being checked, not that its artwork is gone', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const checking: PurchaseView = {
    ...view(),
    orderName: '#1005',
    groups: [],
    lines: [],
    exceptions: ['CHECKOUT_ENFORCEMENT_UNVERIFIED'],
    beingMatched: true,
  };
  let current = view();
  await page.route(`**/api/purchases/v1/${id}`, (route) => route.fulfill({ json: current }));
  await page.route('**/api/purchases/v1?*', (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [checking], nextCursor: null, timeZone: 'UTC' } }),
  );
  const badge = (text: string) => page.locator('s-badge').filter({ hasText: new RegExp(`^${text}$`) });
  const nothingFinal = async () => {
    for (const text of ['Artwork unavailable', 'Artwork needed', 'Needs review'])
      assert.equal(await badge(text).count(), 0, text);
  };
  await page.goto(`${base}/admin/orders`);
  await badge('Still being checked').first().waitFor();
  await nothingFinal();
  await page.goto(`${base}/admin`);
  await badge('Still being checked').waitFor();
  await nothingFinal();

  await page.goto(`${base}/admin/orders/${id}`);
  await exportActions(page).first().waitFor({ state: 'attached' });
  current = checking;
  await exportActions(page)
    .filter({ hasText: 'Download artwork' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) =>
      (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
    );
  await page
    .getByText('Insignia is still matching this order to its design. Try again in a few minutes.', { exact: true })
    .waitFor();

  await page.goto(`${base}/admin/orders/${id}`);
  await page
    .getByText(
      'Insignia is still matching this order to its design. This usually takes a few minutes. Open the order again later.',
      { exact: true },
    )
    .waitFor();
  await badge('Still being checked').waitFor();
  await nothingFinal();
  assert.equal(await exportActions(page).count(), 0);
  assert.equal(await page.locator('s-banner[heading="Order needs review"]').count(), 0);
  assert.equal(await page.getByText(/need(s)? verification/).count(), 0);
});

test('the orders list names Insignia Pro for disabled exports only when the known plan lacks them', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t, {
    INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify({ plans: [{ planHandle: 'insignia-pro' }] }),
  });
  let billing: { productionTools: boolean; logoLater?: boolean } = { productionTools: false, logoLater: false };
  await page.route(`${base}/api/admin/billing`, (route) => route.fulfill({ json: billing }));
  await page.route(`${base}/api/purchases/v1?**`, (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [view('READY')], nextCursor: null } }),
  );
  const note =
    'Downloading production sheets and artwork for several orders at once is part of Insignia Pro. Each order’s own sheet and files are on every plan.';
  const hint = page.locator('s-paragraph').filter({ hasText: note });
  const link = page.locator('s-link[href="/admin/settings/billing"]');
  const noteId = 'orders-production-tools-note';
  const billed = () => page.waitForResponse((response) => response.url().endsWith('/api/admin/billing'));
  const exports = page.locator('.orders-export-action button.admin-action-chip');

  // Free or Standard: the exports stay disabled and the page says why.
  await page.goto(`${base}/admin/orders`);
  await hint.waitFor();
  assert.equal(await hint.getAttribute('id'), noteId);
  assert.equal(await link.innerText(), 'See plans in Billing');
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
  await exports.first().waitFor();
  for (const button of await exports.all()) {
    assert.equal(await button.isDisabled(), true);
    assert.equal(await button.getAttribute('aria-describedby'), noteId);
    assert.equal(await button.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(await button.getAttribute('aria-expanded'), null);
  }

  // A stale or unrecognized plan leaves `logoLater` out: exports still disabled, but no Pro note.
  billing = { productionTools: false };
  let response = billed();
  await page.reload();
  await response;
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await hint.count(), 0);
  assert.equal(await link.count(), 0);

  // Pro: no note.
  billing = { productionTools: true, logoLater: true };
  response = billed();
  await page.reload();
  await response;
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await hint.count(), 0);
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
  await exports.first().waitFor();
  assert.equal(await exports.count(), 2);
  for (const button of await exports.all()) {
    assert.equal(await button.isEnabled(), true);
    assert.equal(await button.getAttribute('aria-describedby'), null);
  }
  const sheets = page.getByRole('button', { name: 'Production sheets', exact: true });
  const dialogId = await sheets.getAttribute('aria-controls');
  assert.ok(dialogId);
  const dialog = page.locator(`s-modal[id="${dialogId}"]`).getByRole('dialog', { name: 'Production sheets' });
  await sheets.press('Enter');
  await dialog.waitFor();
  assert.equal(await sheets.getAttribute('aria-expanded'), null);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await sheets.and(page.locator(':focus-within')).waitFor();
});

test('the products list disables Copy setup with an Insignia Pro hint only when the known plan lacks it', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t, {
    INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify({ plans: [{ planHandle: 'insignia-pro' }] }),
  });
  // The setup-copy actions are installed by the embedded host; the preview flag stands in for them.
  await page.addInitScript(() => {
    new MutationObserver((_records, observer) => {
      if (!document.documentElement) return;
      document.documentElement.dataset.previewSetupCopy = 'true';
      observer.disconnect();
    }).observe(document, { childList: true });
  });
  let billing: { productionTools: boolean; logoLater?: boolean } = { productionTools: false, logoLater: false };
  await page.route(`${base}/api/admin/billing`, (route) => route.fulfill({ json: billing }));
  await page.route(`${base}/api/admin/products?**`, (route) =>
    route.fulfill({
      json: {
        products: [
          {
            id: 'gid://shopify/Product/111',
            title: 'Tee',
            status: 'ACTIVE',
            imageUrl: null,
            variants: [],
            variantsTruncated: false,
            configurationSummary: { state: 'draft', methods: [], locations: [] },
          },
        ],
        nextCursor: null,
      },
    }),
  );
  const copy = page.locator('.resource-selection-desktop button.admin-action-chip', {
    hasText: 'Copy setup to products',
  });
  const mobile = page.locator('#products-mobile-selection-actions s-button');
  const link = page.locator('.resource-selection-bar [href="/admin/settings/billing"]');
  const open = async () => {
    const billed = page.waitForResponse((response) => response.url().endsWith('/api/admin/billing'));
    await page.goto(`${base}/admin/products`);
    await billed;
    await page.getByRole('checkbox', { name: 'Select all shown products on this page' }).first().check();
    await page.locator('.resource-selection-desktop').waitFor();
    await page.waitForLoadState('networkidle');
  };

  // Free or Standard: disabled and names Insignia Pro, without a link to Billing; the mobile menu says the same.
  await open();
  assert.equal(await copy.isDisabled(), true);
  assert.equal(await copy.getAttribute('aria-label'), 'Copy setup to products (Insignia Pro)');
  assert.equal(await copy.innerText(), 'Copy setup to products (Insignia Pro)');
  assert.equal(await link.count(), 0);
  const items = await mobile.evaluateAll((buttons) =>
    buttons.map((button) => ({
      text: button.textContent?.trim(),
      disabled: (button as HTMLElementTagNameMap['s-button']).disabled,
      href: button.getAttribute('href'),
    })),
  );
  assert.deepEqual(items.slice(0, 1), [{ text: 'Copy setup to products (Insignia Pro)', disabled: true, href: null }]);

  // A stale or unrecognized plan leaves `logoLater` out: the action stays hidden, with no Pro hint.
  billing = { productionTools: false };
  await open();
  assert.equal(await copy.count(), 0);
  assert.equal(await link.count(), 0);
  assert.equal(await mobile.filter({ hasText: 'Copy setup' }).count(), 0);

  // Pro: the action is enabled and there is no hint.
  billing = { productionTools: true, logoLater: true };
  await open();
  assert.equal(await copy.isEnabled(), true);
  assert.equal(await copy.getAttribute('aria-label'), 'Copy setup to products');
  assert.equal(await link.count(), 0);
  assert.equal(await mobile.filter({ hasText: '(Insignia Pro)' }).count(), 0);
});

test('an order offers staff only what their rights allow: view it, add artwork, or the owner’s own actions too', {
  timeout: 40000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const rights = {
    viewer: { canUploadArtwork: false, canShareCustomerArtwork: false },
    staff: { canUploadArtwork: true, canShareCustomerArtwork: true, ownerActionsUnavailable: true as const },
    owner: { canUploadArtwork: true, canShareCustomerArtwork: true },
  };
  let person: keyof typeof rights = 'viewer';
  await page.route(`**/api/purchases/v1/${id}`, (r) => r.fulfill({ json: { ...view(), ...rights[person] } }));
  const offered = async () => {
    await page.goto(`${base}/admin/orders/${id}`);
    await page.getByRole('region', { name: 'Artwork Chest', exact: true }).waitFor();
    return {
      upload: await page.getByRole('button', { name: 'Attach artwork', exact: true }).count(),
      link: await page.getByRole('button', { name: 'Copy customer upload link', exact: true }).count(),
      check: await orderMenuItem(page, 'Check order updates in Shopify').evaluate(
        (button: HTMLElementTagNameMap['s-button']) => !button.disabled,
      ),
    };
  };
  assert.deepEqual(await offered(), { upload: 0, link: 0, check: false });
  person = 'staff';
  assert.deepEqual(await offered(), { upload: 1, link: 1, check: false });
  person = 'owner';
  assert.deepEqual(await offered(), { upload: 1, link: 1, check: true });
});
