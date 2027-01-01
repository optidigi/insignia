import type { PurchaseView } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { readGeometry } from './support/merchant-draft.mts';
import './support/browser-state.mts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { exportActions, fixture, sheetPages } from './support/purchase-page.mts';
import { purchaseId as id, purchaseView as view } from './support/purchase-route.mts';
import { until, usageReports } from './support/usage-reports.mts';

function orderBadges(page: Page) {
  return page.locator('.purchase-detail-primary .admin-record-id s-badge');
}
/** Shopify draws this button in its title bar, outside the iframe; the page only declares it. */
function shopifyButton(page: Page) {
  return page.locator('s-page > s-button[slot="secondary-actions"]').filter({ hasText: /^View in Shopify$/ });
}
/** What the browser tells a page whose tab is hidden or shown. */
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
/** Comes back to the tab: the page then reads the order at once. */
async function refreshPurchase(page: Page) {
  const read = page.waitForResponse(
    (r) => r.request().method() === 'GET' && r.url().endsWith(`/purchases/v1/${id}?pixels=1`),
  );
  await setHidden(page, true);
  await setHidden(page, false);
  await (await read).finished();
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => {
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
  assert.equal(await shopifyButton(page).getAttribute('href'), 'shopify://admin/orders/1');
  assert.equal(await shopifyButton(page).getAttribute('target'), '_top');
  assert.equal(await page.locator('s-menu').count(), 0);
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
  // Shopify gives no name now; the page keeps the one it knew.
  await page.getByRole('heading', { name: '#1001', exact: true }).waitFor();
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
test('merchant attaches verified upload, an order locked before stays locked, and permission loss removes private work', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let current = view();
  const asset = '0829a06c-e8c5-40aa-9167-4fb47e443231';
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  let denied = false;
  let attachment: unknown;
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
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
  await page.route(`**/api/purchases/v1/${id}/artwork{,?*}`, (r) => {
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
  const replace = page.getByRole('button', { name: 'Replace artwork', exact: true });
  await replace.waitFor();
  // Everything of the design was refunded: nothing is made, so there is nothing to replace. The file stays.
  const design = required(current.groups[0]);
  const refunded = {
    ...design,
    variants: design.variants.map((item) => ({ ...item, refundedQuantity: item.quantity })),
  };
  const before = current;
  current = { ...current, groups: [refunded, ...current.groups.slice(1)] };
  await refreshPurchase(page);
  await replace.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Download file', exact: true }).first().waitFor();
  current = before;
  await refreshPurchase(page);
  await replace.waitFor();
  // Merchants could lock artwork before; those orders stay locked.
  current = { ...current, artworkVersion: 2, artworkState: 'ARTWORK_LOCKED' };
  await refreshPurchase(page);
  await replace.waitFor({ state: 'detached' });
  assert.equal(await page.locator('s-drop-zone input[type=file]').count(), 0);
  const { named, start } = await usageReports(page);
  await start('order');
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
  assert.deepEqual(named('artwork_file_downloaded'), [{ version: 'current' }], 'a refused download is none');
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
    order: view(),
    /** The server's answer to an attachment. */
    attached: undefined as { status: number; json: unknown } | undefined,
  };
  // Leases are stamped on the page's clock, which `advance` moves ahead of this process.
  const after = (ms: number) => new Date(Date.now() + skipped + ms).toISOString();
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: storage.order }));
  await page.route(`**/api/purchases/v1/${id}/artwork{,?*}`, (r) => {
    storage.attachment = r.request().postDataJSON();
    if (storage.attached) return r.fulfill(storage.attached);
    const order = view();
    required(required(order.groups[0]).placements[0]).currentAssetId = asset;
    return r.fulfill({ json: { ...order, artworkVersion: 1 } });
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
  await said('Up to 20 MB.');
  // From disk: sending this many bytes to the browser can take longer than a test may wait.
  const folder = await mkdtemp(join(tmpdir(), 'insignia-heavy-'));
  t.after(() => rm(folder, { recursive: true }));
  await writeFile(join(folder, 'heavy.svg'), Buffer.alloc(20 * 1024 * 1024 + 1));
  await page.locator('s-drop-zone input[type=file]').setInputFiles(join(folder, 'heavy.svg'));
  await said('Choose an image no larger than 20 MB.');
  assert.equal(storage.admissions, 0, 'a file over the byte limit is never sent');
  for (const [rejection, text] of [
    [
      'DIMENSIONS_TOO_LARGE',
      'This image is too large (max 12000 px per side and 50 megapixels). Resize it and try again.',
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

/** One print of 10 by 10 cm on a photo that was measured, with an image of so many pixels wide and high. */
function measuredOrder(edge: number | undefined, change: { assetId?: string; unmeasured?: boolean } = {}) {
  const order = view('READY');
  const group = required(order.groups[0]);
  group.placements[0] = {
    ...required(group.placements[0]),
    currentAssetId: change.assetId ?? '0829a06c-e8c5-40aa-9167-4fb47e443231',
    currentExpiresAt: new Date(Date.now() + 40 * 86400000).toISOString(),
    ...(edge && { pixels: { width: edge, height: edge } }),
  };
  group.payloadExpiresAt = new Date(Date.now() + 40 * 86400000).toISOString();
  group.geometry = readGeometry({
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'photo', width: 100, height: 100 },
        variantImages: [],
        placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.3 } }],
      },
    ],
    steps: [
      {
        id: 'small',
        widthFraction: 1,
        heightFraction: 1,
        ...(!change.unmeasured && { physicalMm: { width: 100, height: 100 } }),
      },
    ],
  });
  return order;
}

test('an image that is too small for its printed size is labelled on the order page, until it is replaced', {
  timeout: 30000,
}, async (t) => {
  const { page, storage, attach, choose, image } = await openUploader(t);
  const row = page.getByRole('region', { name: 'Artwork Chest', exact: true });
  const label = row.getByText('Low resolution', { exact: true });
  const shows = async (order: PurchaseView, text: string | null) => {
    storage.order = order;
    await page.reload();
    await row.getByText('Attached', { exact: true }).waitFor();
    assert.equal(await label.count(), text ? 1 : 0);
    if (text) await row.getByText(text, { exact: true }).waitFor();
  };
  await shows(measuredOrder(284), null);
  await shows(measuredOrder(40, { unmeasured: true }), null);
  // A server from before the pixels, and a vector file.
  await shows(measuredOrder(undefined), null);
  // The next read reaches a server with them: the label comes without a reload.
  storage.order = measuredOrder(283);
  await refreshPurchase(page);
  await label.waitFor();
  await shows(measuredOrder(283), '283 × 283 px. For a sharp print: at least 394 × 394 px.');
  await row.getByRole('button', { name: 'Download file', exact: true }).waitFor();

  // Another small image shows its own size, a large one ends the label; the page asks for the pixels each time.
  for (const [edge, assetId] of [
    [180, 'a829a06c-e8c5-40aa-9167-4fb47e443231'],
    [1000, 'b829a06c-e8c5-40aa-9167-4fb47e443231'],
  ] as const) {
    storage.attached = { status: 200, json: { ...measuredOrder(edge, { assetId }), artworkVersion: edge } };
    await row.getByRole('button', { name: 'Replace artwork', exact: true }).click();
    await choose('logo.svg');
    await image.waitFor();
    const sent = page.waitForRequest((request) => request.url().endsWith(`/purchases/v1/${id}/artwork?pixels=1`));
    await row.locator('.purchase-artwork-replacement-actions s-button[variant="primary"]').click();
    await sent;
    await image.waitFor({ state: 'detached' });
    if (edge === 180) await row.getByText('180 × 180 px. For a sharp print: at least 394 × 394 px.').waitFor();
    else await label.waitFor({ state: 'detached' });
  }
  assert.equal(await attach.count(), 0);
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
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
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/preview?place=*`, (r) =>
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/preview?place=*`, (r) =>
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByRole('heading', { name: 'Refund records', exact: true }).waitFor();
  await page.getByText('Test', { exact: true }).waitFor();
  await page.getByText('Refunds may still be pending. Check Shopify.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Show Refund details', exact: true }).click();
  await page.getByText('Purchased shirt: 1 recorded for refund, USD 45.00', { exact: true }).waitFor();
  assert.equal(await page.getByText(/1 refunded/).count(), 0);
  // A refund of only an amount has no details to show (#1365).
  current = {
    ...current,
    refunds: current.refunds.map((refund) => ({ ...refund, amountMinor: '500', lines: [] })),
  };
  await refreshPurchase(page);
  await page.getByText('USD 5.00', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Show Refund details', exact: true }).count(), 0);
  // An order edit that removes an item leaves a refund record without money.
  current = { ...current, isTest: null, refunds: current.refunds.map((refund) => ({ ...refund, amountMinor: '0' })) };
  await refreshPurchase(page);
  await page.getByText('Test', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('Refund records', { exact: true }).count(), 0);
  assert.equal(await page.getByText('USD 0.00', { exact: true }).count(), 0);
  assert.equal(await page.getByText('Test', { exact: true }).count(), 0);
});

test('the discount, shipping and tax stand above the order total, and stay while Shopify is busy', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let current: PurchaseView = {
    ...view(),
    originalTotalMinor: '9401',
    charged: { itemsMinor: '9000', discountMinor: '1000', shippingMinor: '595', taxMinor: '806' },
  };
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  const payment = page.locator('s-section', { has: page.getByText('Original order total', { exact: true }) }).last();
  await payment.waitFor();
  const text = async () => (await payment.innerText()).replace(/\s/g, '');
  const rows = 'SubtotalUSD90.00Discount−USD10.00ShippingUSD5.95TaxesUSD8.06OriginalordertotalUSD94.01';
  assert.ok((await text()).includes(rows), await text());
  const { charged: _, ...busy } = current;
  current = { ...busy, financialStatus: 'PAID' };
  await refreshPurchase(page);
  await page.getByText('Paid', { exact: true }).first().waitFor();
  assert.ok((await text()).includes(rows), await text());
  // Nothing in between: the total speaks for itself.
  current = {
    ...current,
    financialStatus: 'PENDING',
    originalTotalMinor: '9000',
    charged: { itemsMinor: '9000', discountMinor: '0', shippingMinor: '0' },
  };
  await refreshPurchase(page);
  await payment.getByText('Subtotal', { exact: true }).waitFor({ state: 'hidden' });
  assert.ok((await text()).includes('OriginalordertotalUSD90.00'), await text());
});

test('a single-variant (Default Title) line shows no variant label; only a failed lookup says unavailable', {
  timeout: 15000,
}, async (t) => {
  const { page, base } = await fixture(t);
  // Shopify reports no variant title for a product's only "Default Title" variant.
  let current: PurchaseView = view();
  required(current.lines[0]).variantTitle = null;
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByRole('region', { name: 'Purchased shirt customization', exact: true }).waitFor();
  await page.getByText('× 2', { exact: true }).waitFor();
  assert.equal(await page.getByText('Variant name unavailable', { exact: true }).count(), 0);

  // A failed label lookup resolves neither the product nor the variant title.
  current = view();
  required(current.lines[0]).title = null;
  required(current.lines[0]).variantTitle = null;
  await page.reload();
  await page.getByText('Variant name unavailable', { exact: true }).first().waitFor();
});

test('only an order paid in another currency shows how each surcharge was converted', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t);
  let order = view();
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: order }));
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.route('https://private.example/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4IycHAALyARlzRAvLAAAAAElFTkSuQmCC',
        'base64',
      ),
    }),
  );
  const sheets = await sheetPages(page);
  await page.goto(`${base}/admin/orders/${id}`);
  // The page action lives in Shopify's title bar; dispatch its declared command on the dialog it targets.
  await exportActions(page)
    .filter({ hasText: 'Production sheet' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) =>
      (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
    );
  await page.getByRole('button', { name: 'Download PDF', exact: true }).waitFor();
  const drawn = (await sheets()).flat().flatMap(({ kind, text }) => (kind === 'text' ? [text] : []));

  assert.deepEqual(
    drawn.filter((text) => /^(Black|White)/.test(text)),
    ['Black / M', 'Black / L', 'White / M', 'Black', 'White'],
    'a row for each variant, then the colours each photo is for',
  );
  assert.equal(
    drawn.filter((text) => text.includes('Plain mug')).length,
    1,
    'a product without variants is named once, at the top',
  );
});

test('an unpaid order’s notice leaves the production sheet’s facts in view', { timeout: 20000 }, async (t) => {
  const { page, base } = await fixture(t);
  const current = view();
  current.firstPaidAt = null;
  current.financialStatus = 'PENDING';
  for (const entry of [current.lines[0], current.groups[0]?.variants[0]]) required(entry).quantity = 10_064;
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/admin/orders/${id}`);
  // The same badge at the top and at the payment: Shopify's.
  const paid = page.locator('s-badge').filter({ hasText: /^Pending$/ });
  await paid.nth(1).waitFor();
  assert.deepEqual(
    await paid.evaluateAll((badges) => badges.map((badge) => (badge as HTMLElementTagNameMap['s-badge']).tone)),
    ['caution', 'caution'],
  );
  await exportActions(page)
    .filter({ hasText: 'Production sheet' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) =>
      (document.getElementById(button.commandFor) as HTMLElementTagNameMap['s-modal']).showOverlay(),
    );
  await page.getByText('Hold: check payment and refund records in Shopify', { exact: true }).waitFor();
  await page.locator('.production-sheet-facts').getByText('10,064 items', { exact: true }).waitFor();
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/preview?sheet=1&place=*`, (route) =>
    route.fulfill({ json: { url: 'https://private.example/logo.png', expiresAt, aspectRatio: 2 } }),
  );
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?metadata=1&place=*`, (route) =>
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
  const sheets = await sheetPages(page);
  await page.goto(`${base}/admin/orders/${id}`);
  const items = page.locator('.purchase-items');
  await items.getByText('1 refunded or removed · 2 items', { exact: true }).waitFor();
  assert.equal(await items.getByText('Refunded or removed: don’t make', { exact: true }).count(), 2);
  await page.getByText('2 items', { exact: true }).filter({ visible: true }).first().waitFor();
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
  const drawn = (await sheets()).flat().flatMap(({ kind, text }) => (kind === 'text' ? [text] : []));
  const row = (name: string) => drawn.slice(drawn.indexOf(name), drawn.indexOf(name) + 3);
  assert.deepEqual(row('1. Purchased shirt'), ['1. Purchased shirt', 'Variant', 'Quantity']);
  assert.deepEqual(row('Blue / M'), ['Blue / M', '1 refunded or removed', '2']);
  assert.deepEqual(row('Blue / L'), ['Blue / L', '2 refunded or removed', '0']);
  const totals = drawn.flatMap((text, index) => (text === 'Total' ? [drawn[index + 1]] : []));
  assert.deepEqual(totals, ['2'], 'what is left to make of the shirt; the mug has no page');
  assert.equal(drawn.filter((text) => /mug|don’t make/.test(text)).length, 0);
  // The logo is twice as wide as high, in an area of 10 by 10 centimetres.
  assert.deepEqual(
    drawn.filter((text) => /\d cm$/.test(text)),
    ['10 × 5 cm', '10 × 5 cm'],
    'the size to print on each side of the shirt',
  );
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
  timeout: 45000,
}, async (t) => {
  const { page, base, orders } = await openExports(t, 1);
  const order = required(orders[0]);
  // Enough designs for a second page.
  for (let index = 2; index < 8; index++) {
    order.lines.push({ ...required(order.lines[1]), orderLineId: `line${index + 1}` });
    order.groups.push({ ...required(order.groups[1]), index });
  }
  const count = (quantity: number) => {
    order.lines = order.lines.map((line) => ({ ...line, quantity }));
    for (const group of order.groups) group.variants = group.variants.map((variant) => ({ ...variant, quantity }));
  };
  count(6);
  Object.assign(order, { financialStatus: 'PAID', orderEditedAt: '2026-10-21T10:00:00.000Z' });
  const sheets = await sheetPages(page);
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
  await sheet.getByRole('button', { name: 'Download PDF', exact: true }).waitFor({ timeout: 15000 });
  const pages = await sheets();
  assert.ok(pages.length > 1);
  assert.ok(
    pages.every((drawn) => drawn.some(({ text }) => text === 'Order edited Oct 21, 2026')),
    'on every page',
  );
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
    /** The place whose logo the shopper changed after the page read the order. */
    changed: undefined as string | undefined,
    denied: false,
    /** The file behind every logo link. */
    logo: image,
  };
  const changed = (url: string) => !!storage.changed && new URL(url).searchParams.get('place') === storage.changed;
  const advance = async (ms: number) => {
    skipped += ms;
    await page.clock.fastForward(ms);
  };
  /** Moves the time of day during a request, without firing the timer that limits that request. */
  const delay = async (ms: number) => {
    skipped += ms;
    await page.clock.setSystemTime(now());
  };
  await page.route(`${base}/api/admin/billing?for=orders`, (r) =>
    r.fulfill({ json: { productionTools: true, logoLater: true } }),
  );
  await page.route(`${base}/api/purchases/v1?**`, (r) =>
    r.fulfill({ json: { version: 'm8-purchase-list-v1', items: orders, nextCursor: null } }),
  );
  for (const order of orders) {
    const path = `**/api/purchases/v1/${order.purchaseId}`;
    await page.route(`${path}{,?*}`, (r) => {
      if (storage.denied) return r.fulfill({ status: 403, json: { error: 'DENIED' } });
      // Every read signs new photo links.
      const photos = (productId: string) => ({
        [`photo-${productId}`]: `https://private.example/photo-${productId}.png?end=${now() + 60000}`,
      });
      return r.fulfill({
        json: { ...order, groups: order.groups.map((group) => ({ ...group, imageUrls: photos(group.productId) })) },
      });
    });
    await page.route(`${path}/artwork/*/preview*`, async (r) => {
      storage.logoReads++;
      await storage.beforeLogo();
      if (changed(r.request().url())) return r.fulfill({ status: 409, json: { error: 'CONFLICT' } });
      const end = now() + 300000;
      // Each link has its own signature.
      const url = `https://private.example/logo.png?end=${end}&read=${storage.logoReads}`;
      return r.fulfill({ json: { url, expiresAt: new Date(end).toISOString(), aspectRatio: 1 } });
    });
    await page.route(`${path}/artwork/*/download?metadata=1&place=*`, (r) =>
      r.fulfill({
        ...(changed(r.request().url()) && { status: 409 }),
        json: {
          url: `https://private.example/logo.png?end=${now() + 300000}`,
          expiresAt: until(300000),
          sha256: createHash('sha256').update(storage.logo).digest('hex'),
          byteLength: storage.logo.byteLength,
          contentType: 'image/png',
        },
      }),
    );
  }
  await page.route('https://private.example/**', (r) =>
    now() < Number(new URL(r.request().url()).searchParams.get('end'))
      ? r.fulfill({ contentType: 'image/png', body: storage.logo, headers: { 'Access-Control-Allow-Origin': '*' } })
      : r.fulfill({ status: 403, headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await page.addInitScript(() => {
    const pages = new Map<string, Blob>();
    Object.assign(window, { pages });
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      const url = create(source);
      if (source instanceof Blob && source.type === 'image/png') pages.set(url, source);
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
    held: () => page.evaluate(() => (window as unknown as { pages: Map<string, Blob> }).pages.size),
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
  assert.equal(await held(), 2, 'every product has its own page');
  // The bytes of the page pictures.
  const picture = () =>
    page.evaluate(async () => {
      const blobs = [...(window as unknown as { pages: Map<string, Blob> }).pages.values()];
      return Array.from(new Uint8Array(await new Blob(blobs).arrayBuffer())).join();
    });
  const first = await picture();
  await advance(30 * 60000);
  assert.equal(pdfPages(await download('Download PDF')), 2);
  assert.equal(storage.logoReads, reads, 'no logo is read again');
  await close();
  assert.equal(await held(), 0);

  // Opened again, the sheet is made afresh; a logo replaced meanwhile refuses the download.
  await open('Production sheet');
  await pdf.waitFor();
  assert.ok(storage.logoReads > reads);
  assert.equal((await picture()) === first, true, 'the same order gives the same sheet');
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
  await page.getByText('Artwork access expired. Try again to prepare a fresh sheet.', { exact: true }).waitFor();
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

test('an order with four of the largest artwork files downloads as one ZIP', { timeout: 60000 }, async (t) => {
  const { page, base, orders, storage, open, download } = await openExports(t, 1);
  storage.logo = Buffer.alloc(20 * 1024 * 1024);
  const order = required(orders[0]);
  order.groups = Array.from({ length: 4 }, (_, index) => {
    const group = required(order.groups[index % 2]);
    const currentAssetId = `${index}829a06c-e8c5-40aa-9167-4fb47e443231`;
    return { ...group, index, placements: group.placements.map((placement) => ({ ...placement, currentAssetId })) };
  });
  await page.goto(`${base}/admin/orders/${id}`);
  await open('Download artwork');
  assert.ok((await download('Download ZIP')).byteLength > 4 * storage.logo.byteLength);
});

test('a logo that the shopper changed meanwhile gets on no sheet and in no ZIP', { timeout: 20000 }, async (t) => {
  const { page, base, storage, open, pdf } = await openExports(t, 1);
  await page.goto(`${base}/admin/orders/${id}`);
  // Both designs have the same logo; the shopper changed it on the second one only.
  storage.changed = '1:front';
  await open('Production sheet');
  await page
    .getByText('The order changed. Try again to prepare the latest sheet.', { exact: true })
    .filter({ visible: true })
    .waitFor();
  storage.changed = undefined;
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await pdf.waitFor();
  await page.keyboard.press('Escape');
  await pdf.waitFor({ state: 'hidden' });
  storage.changed = '1:front';
  await open('Download artwork');
  await page
    .getByText('An order changed. Prepare the latest files before downloading.', { exact: true })
    .filter({ visible: true })
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Download ZIP', exact: true }).count(), 0);
});

test('an open page downloads no logo that the shopper changed: it shows the new one first', {
  timeout: 20000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const [first, second] = ['0829a06c-e8c5-40aa-9167-4fb47e443231', '1829a06c-e8c5-40aa-9167-4fb47e443231'];
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const withLogo = (assetId: string, artworkVersion: number): PurchaseView => {
    const order = view('READY');
    return {
      ...order,
      artworkVersion,
      groups: order.groups.map((group) => ({
        ...group,
        placements: group.placements.map((placement) => ({
          ...placement,
          currentAssetId: assetId,
          currentExpiresAt: expiresAt,
        })),
      })),
    };
  };
  let current = withLogo(first, 1);
  const downloads: string[] = [];
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/*/download?name=*`, (r) => {
    const url = new URL(r.request().url());
    const asset = required(url.pathname.split('/').at(-2));
    assert.equal(url.searchParams.get('place'), '0:front');
    downloads.push(asset);
    return r.fulfill(
      asset === second
        ? { json: { url: 'https://private.example/original.svg', expiresAt } }
        : { status: 409, json: { error: 'CONFLICT' } },
    );
  });
  await page.route('https://private.example/original.svg', (r) =>
    r.fulfill({ body: '<svg/>', headers: { 'Content-Disposition': 'attachment; filename="logo.svg"' } }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  const button = page
    .getByRole('region', { name: 'Artwork Chest', exact: true })
    .getByRole('button', { name: 'Download file', exact: true });
  await button.waitFor();
  current = withLogo(second, 2);
  const read = page.waitForResponse(
    (r) => r.request().method() === 'GET' && r.url().endsWith(`/purchases/v1/${id}?pixels=1`),
  );
  await button.click();
  await (await read).finished();
  await settle(page);
  const downloaded = page.waitForEvent('download');
  await button.click();
  await downloaded;
  assert.deepEqual(downloads, [first, second]);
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

for (const [action, file] of [
  ['Production sheet', 'Download PDF'],
  ['Production sheets', 'Download PDF'],
  ['Download artwork', 'Download ZIP'],
] as const) {
  test(`closing ${action} during its download check lets a fresh export finish`, { timeout: 40000 }, async (t) => {
    const { page, base, open, held, download } = await openExports(t, 2);
    const single = action === 'Production sheet';
    await page.goto(`${base}/admin/orders${single ? `/${id}` : ''}`);
    if (!single) await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
    const show = () => (single ? open(action) : page.getByRole('button', { name: action, exact: true }).press('Enter'));
    const button = page.getByRole('button', { name: file, exact: true });
    const usage = await usageReports(page);
    await usage.start(single ? 'order' : 'orders');
    await show();
    await button.waitFor();

    const path = `${base}/api/purchases/v1/${id}${file === 'Download PDF' ? '?note=1&pixels=1' : ''}`;
    const late = Promise.withResolvers<void>();
    const replied = Promise.withResolvers<void>();
    await page.route(
      path,
      async (route) => {
        await late.promise;
        await route.fulfill({ status: 403, json: { error: 'DENIED' } }).catch(() => {});
        replied.resolve();
      },
      { times: 1 },
    );
    const recheck = page.waitForRequest(path);
    let downloads = 0;
    page.on('download', () => downloads++);
    await button.click();
    const pending = await recheck;
    const aborted = page.waitForEvent('requestfailed', (request) => request === pending);
    try {
      await page.keyboard.press('Escape');
      await aborted;
      await button.waitFor({ state: 'hidden' });
      assert.equal(await held(), 0);
      await show();
      await button.waitFor();
    } finally {
      late.resolve();
    }
    await replied.promise;
    const bytes = await download(file);
    assert.equal(downloads, 1);
    await until(() => usage.events.length > 0);
    assert.deepEqual(usage.events, [
      file === 'Download ZIP'
        ? { name: 'artwork_zip_downloaded', properties: { orders: 2, files: 2, omitted: 0 } }
        : { name: 'production_sheet_downloaded', properties: { orders: single ? 1 : 2, omitted: 0 } },
    ]);
    assert.ok(bytes.subarray(0, 4).equals(Buffer.from(file === 'Download PDF' ? '%PDF' : 'PK\x03\x04')));
  });
}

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

test('sheets for several orders name the order they are at, and leave out what is refunded', {
  timeout: 40000,
}, async (t) => {
  const { page, base, orders, storage, pdf, download } = await openExports(t, 2);
  const first = required(orders[0]);
  // The orders share their designs, so only the first one gets its own.
  first.groups = first.groups.map((group, index) => ({
    ...group,
    variants: group.variants.map((variant) => ({ ...variant, ...(index && { refundedQuantity: variant.quantity }) })),
  }));
  const progress = new Set<string>();
  storage.beforeLogo = async () => {
    progress.add(
      await page.locator('s-modal[heading="Production sheets"] div[role="status"] > s-stack > s-text').innerText(),
    );
  };
  await page.goto(`${base}/admin/orders`);
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
  await page.getByRole('button', { name: 'Production sheets', exact: true }).press('Enter');
  await pdf.waitFor();
  assert.deepEqual([...progress], ['Preparing order 1 of 2', 'Preparing order 2 of 2']);
  assert.equal(pdfPages(await download('Download PDF')), 3, 'one design of the first order, two of the second');
});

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

test('the sheets of 20 made-up orders keep every name and count, with nothing off the page or over other text', {
  timeout: 90000,
}, async (t) => {
  const { page, base, orders, pdf, held } = await openExports(t, 20);
  // The same orders on every run.
  let seed = 1319;
  const upTo = (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * max);
  };
  const one = <T,>(values: readonly T[]) => required(values[upTo(values.length)]);
  const options = [
    'Navy',
    'S',
    '2XL',
    '330 ml',
    'Heather grey melange',
    '116 cm (5-6 years)',
    'Lebensmittelgeeignetespezialbeschichtungen',
    '深蓝色',
    'أزرق داكن',
    'W'.repeat(70),
  ];
  const places = ['Chest', 'Linker Ärmel außen, zwei Fingerbreit über dem Bündchen und neben der Naht'];
  let tooSmall = 0;
  const sides = ['Front', 'Seitenansicht links mit Blick auf die innere Brusttasche oben'];
  const titles = ['Mug', 'Emaillierte Campingtasse mit Edelstahlrand, Deckel und Geschenkverpackung für die Familie'];
  // Without spaces, because a long text is wrapped; # ends a count.
  const expected = { counts: [] as string[], texts: [] as string[] };
  const plain = (...values: string[]) => values.join('').replace(/\s/g, '');
  for (const order of orders) {
    const line = required(order.lines[0]);
    const group = required(order.groups[0]);
    const placement = required(group.placements[0]);
    order.lines = [];
    order.groups = Array.from({ length: one([1, 1, 2, 3, 6]) }, (_, index) => {
      const productId = String(900 + index);
      const title = one(titles);
      const variants = Array.from({ length: one([1, 2, 3, 8, 9, 20, 32]) }, (_, variant) => {
        const quantity = one([1, 2, 24, 1250, 10000]);
        const refundedQuantity = upTo(8) === 0 ? 1 + upTo(quantity) : 0;
        const variantTitle = `${one(options)} / ${one(options)} ${variant + 1}`;
        const left = (quantity - refundedQuantity).toLocaleString('en');
        const refunded = refundedQuantity ? `${refundedQuantity.toLocaleString('en')} refunded or removed` : '';
        expected.counts.push(left);
        expected.texts.push(plain(variantTitle, refunded, left, '#'));
        const counts = { variantId: String(variant + 1), quantity, ...(refundedQuantity && { refundedQuantity }) };
        order.lines.push({
          ...line,
          ...counts,
          orderLineId: `line${index}-${variant}`,
          productId,
          title,
          variantTitle,
        });
        return counts;
      });
      const views = Array.from({ length: one([1, 1, 2, 4]) }, (_, view) => ({
        id: `view${view}`,
        image: { revisionId: `photo-${productId}`, width: 100, height: 100 },
        variantImages: [],
        placements: Array.from({ length: one([1, 1, 2, 8]) }, (_, area) => ({
          id: `area${view}-${area}`,
          rect: { centerX: 0.2 + upTo(6) / 10, centerY: 0.2 + upTo(6) / 10, width: 0.3, height: 0.2 },
        })),
      }));
      const areas = views.flatMap((view) => view.placements);
      const names = views.map((view) => [view.id, one(sides)] as const);
      expected.texts.push(...names.map(([, name]) => plain(name)));
      const named = Object.fromEntries(areas.map(({ id }) => [id, one(places)]));
      expected.texts.push(...Object.values(named).map((name) => plain(name)));
      const total = variants.reduce((sum, { quantity, refundedQuantity = 0 }) => sum + quantity - refundedQuantity, 0);
      expected.texts.push(plain(title), plain('Total', total.toLocaleString('en'), '#'));
      return {
        ...group,
        index,
        productId,
        variants,
        placements: areas.map(({ id }) => {
          const stepId = one(['small', 'unmeasured']);
          // At 8.55 cm wide, 243 pixels are 72 per inch.
          const edge = one([40, 242, 243]);
          if (stepId === 'small' && edge < 243 && total) tooSmall++;
          return { ...placement, id, stepId, pixels: { width: edge, height: edge } };
        }),
        geometry: readGeometry({
          version: 'm5-geometry-v1',
          views,
          steps: [
            { id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 85.5, height: 1200 } },
            { id: 'unmeasured', widthFraction: 1, heightFraction: 1 },
          ],
        }),
        presentation: {
          version: 'm5-presentation-v1' as const,
          labels: { placements: named, methods: {}, steps: {}, views: Object.fromEntries(names) },
        },
      };
    });
  }
  const sheets = await sheetPages(page);
  await page.goto(`${base}/admin/orders`);
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
  await page.getByRole('button', { name: 'Production sheets', exact: true }).press('Enter');
  await pdf.waitFor({ timeout: 80000 });
  const pages = (await sheets()).map((drawn) => drawn.filter(({ kind }) => kind === 'text'));
  const wrong: string[] = [];
  for (const [index, drawn] of pages.entries()) {
    for (const { text, x, y, width } of drawn)
      if (x < 62 || x + width > 1178 || y > 1710) wrong.push(`${index + 1}: "${text}" is off the page`);
    // The placement numbers lie on the photo; the renderer keeps those apart itself.
    const texts = drawn.filter(({ text }) => !/^P\d+$/.test(text));
    for (const [position, a] of texts.entries())
      for (const b of texts.slice(position + 1))
        if (
          a.x + a.width - 1 > b.x &&
          b.x + b.width - 1 > a.x &&
          a.y - 1 > b.y - b.size * 0.72 &&
          b.y - 1 > a.y - a.size * 0.72
        )
          wrong.push(`${index + 1}: "${a.text}" lies over "${b.text}"`);
  }
  const all = pages.flat();
  const counts = all.flatMap(({ bold, text }, index) =>
    bold && /^[\d,]+$/.test(text) && all[index - 1]?.text !== 'Total' ? [text] : [],
  );
  const text = plain(
    ...all.map((drawn) => (drawn.bold && /^[\d,]+$/.test(drawn.text) ? `${drawn.text}#` : drawn.text)),
  );
  assert.deepEqual(wrong.slice(0, 5), []);
  assert.equal(pages.length, await held(), 'every page that was drawn is in the sheet');
  assert.deepEqual(counts.sort(), expected.counts.sort());
  assert.ok(tooSmall > 20);
  assert.equal(all.filter(({ text }) => text === 'Low resolution').length, tooSmall);
  assert.equal(text.split('px.Forasharpprint:atleast337×337px.').length - 1, tooSmall);
  // Each count beside its own variant, each total beside its own product, and every side by its name.
  assert.deepEqual(
    expected.texts.filter((expected) => !text.includes(expected)),
    [],
  );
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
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

/** Counts how often the page read the order. */
function countReads(page: Page) {
  let reads = 0;
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().endsWith(`/purchases/v1/${id}?pixels=1`)) reads++;
  });
  return () => reads;
}
const canceled = (page: Page) => orderBadges(page).filter({ hasText: /^Canceled$/ });
/** Long enough for an answer to reach the screen, for checks that nothing changes. */
const settle = (page: Page) => page.waitForTimeout(300);

test('an open order page shows news within a minute, at once on return, and never asks from a hidden tab', {
  timeout: 40000,
}, async (t) => {
  const { page, base, orders, advance } = await openExports(t, 1);
  const order = required(orders[0]);
  const placement = required(required(order.groups[1]).placements[0]);
  const { currentAssetId } = placement;
  placement.currentAssetId = null;
  const reads = countReads(page);
  await page.goto(`${base}/admin/orders/${id}`);
  await orderBadges(page).filter({ hasText: 'Artwork needed' }).waitFor();
  assert.equal(reads(), 1);

  // A read without news changes nothing on the page, although its photo links are new.
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver((changes) => {
      for (const { type, target } of changes) seen.push(`${type} ${target.nodeName}`);
    }).observe(required(document.querySelector('s-page')), { subtree: true, childList: true, attributes: true });
    function required<T>(value: T | null): T {
      if (!value) throw new Error('No page');
      return value;
    }
  });
  await advance(50_000);
  await settle(page);
  assert.equal(reads(), 1);
  await advance(11_000);
  await settle(page);
  assert.equal(reads(), 2);
  assert.deepEqual(await page.evaluate(() => (window as unknown as { seen: string[] }).seen), []);

  // The customer sends the missing logo.
  placement.currentAssetId = currentAssetId;
  order.artworkVersion++;
  await advance(61_000);
  await orderBadges(page).filter({ hasText: 'Artwork complete' }).waitFor();

  await setHidden(page, true);
  const before = reads();
  order.cancelledAt = '2026-10-13T00:00:00.000Z';
  await advance(10 * 60_000);
  await settle(page);
  assert.equal(reads(), before);
  await setHidden(page, false);
  await canceled(page).waitFor();
  assert.equal(reads(), before + 1);
});

test('names stay when Shopify is busy; one lost read is silent, three offer Try again, lost access hides the order', {
  timeout: 40000,
}, async (t) => {
  const { page, base } = await fixture(t);
  await page.clock.install();
  let current: PurchaseView = { ...view(), orderName: '#1001', timeZone: 'Europe/Amsterdam' };
  let status = 200;
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) =>
    status === 200 ? r.fulfill({ json: current }) : r.fulfill({ status, json: { error: 'NO' } }),
  );
  const reads = countReads(page);
  const answered = async (action: () => Promise<unknown>) => {
    const answer = page.waitForResponse((response) => response.url().endsWith(`/purchases/v1/${id}?pixels=1`));
    await action();
    await answer;
    await settle(page);
  };
  const pass = () => page.clock.fastForward(61_000);
  const minute = () => answered(pass);
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByRole('heading', { name: '#1001', exact: true }).waitFor();
  const date = page.locator('s-text[data-date-time="2026-10-12T12:00:00Z"]');
  const localDate = await date.innerText();
  assert.doesNotMatch(localDate, /UTC/);

  const line = required(current.lines[0]);
  current = {
    ...current,
    orderName: null,
    timeZone: undefined,
    lines: [{ ...line, title: null, variantTitle: null }],
    cancelledAt: '2026-10-13T00:00:00.000Z',
  };
  await minute();
  await canceled(page).waitFor();
  await page.getByRole('heading', { name: '#1001', exact: true }).waitFor();
  await page.getByText('Purchased shirt', { exact: true }).first().waitFor();
  assert.equal(await date.innerText(), localDate);

  const retry = page.getByRole('button', { name: 'Try again', exact: true });
  const failed = page.getByText('The order could not be refreshed. Showing the last loaded details. Try again.', {
    exact: true,
  });
  status = 503;
  await minute();
  await minute();
  assert.equal(await failed.count(), 0);
  // A read that works in between starts the count again.
  status = 200;
  await minute();
  status = 503;
  await minute();
  await minute();
  assert.equal(await failed.count(), 0);
  await minute();
  await failed.waitFor();
  await page.getByRole('heading', { name: '#1001', exact: true }).waitFor();
  await minute();
  assert.equal(await failed.count(), 1);
  status = 200;
  await answered(() => retry.click());
  await failed.waitFor({ state: 'detached' });

  // It also ends by itself.
  status = 503;
  for (let read = 0; read < 3; read++) await minute();
  await failed.waitFor();
  status = 200;
  await minute();
  await failed.waitFor({ state: 'detached' });

  status = 403;
  await minute();
  await page
    .getByText('Your Shopify identity or permission could not be verified. Reopen from Shopify Admin.', { exact: true })
    .waitFor();
  assert.equal(await page.getByText('Purchased shirt', { exact: true }).count(), 0);
  const before = reads();
  await pass();
  await setHidden(page, false);
  await settle(page);
  assert.equal(reads(), before, 'nothing is asked after access ended');
});

test('an order that no longer exists leaves the page', { timeout: 20000 }, async (t) => {
  const { page, base } = await fixture(t);
  let found = true;
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) =>
    found ? r.fulfill({ json: view() }) : r.fulfill({ status: 404, json: { error: 'NOT_FOUND' } }),
  );
  await page.goto(`${base}/admin/orders/${id}`);
  await page.getByText('Purchased shirt', { exact: true }).first().waitFor();
  found = false;
  await refreshPurchase(page);
  await page
    .getByText('This order could not be found. Return to Orders and select an available order.', { exact: true })
    .waitFor();
  assert.equal(await page.getByText('Purchased shirt', { exact: true }).count(), 0);
});

test('a slow read never replaces a newer order, and stops when the tab is hidden', { timeout: 20000 }, async (t) => {
  const { page, storage, asset, attach, choose, image } = await openUploader(t);
  await choose('safe.svg');
  await image.waitFor();
  const old = storage.order;
  const complete: PurchaseView = {
    ...old,
    artworkVersion: 1,
    artworkState: 'READY',
    groups: old.groups.map((group) => ({
      ...group,
      placements: group.placements.map((placement) => ({
        ...placement,
        currentAssetId: asset,
        currentExpiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      })),
    })),
  };
  const slow = Promise.withResolvers<void>();
  await page.route(`**/api/purchases/v1/${id}{,?*}`, async (r) => {
    await slow.promise;
    // A stopped request cannot be answered.
    await r.fulfill({ json: old }).catch(() => {});
  });
  const asked = () =>
    page.waitForRequest((r) => r.method() === 'GET' && r.url().endsWith(`/purchases/v1/${id}?pixels=1`));
  const stopped = () => page.waitForEvent('requestfailed', (r) => r.url().endsWith(`/purchases/v1/${id}?pixels=1`));
  let request = asked();
  await setHidden(page, false);
  await request;
  const hidden = stopped();
  await setHidden(page, true);
  await hidden;

  request = asked();
  await setHidden(page, false);
  await request;
  const replaced = stopped();
  storage.attached = { status: 200, json: complete };
  await attach.click();
  await orderBadges(page).filter({ hasText: 'Artwork complete' }).waitFor();
  await replaced;
  slow.resolve();
  await settle(page);
  assert.equal(await orderBadges(page).filter({ hasText: 'Artwork complete' }).count(), 1);
});

/** The order of the uploader with a second placement, `Back`, that has a logo. */
function twoPlacements(asset: string): PurchaseView {
  const order = view();
  const group = required(order.groups[0]);
  group.placements.push({
    ...required(group.placements[0]),
    id: 'back',
    currentAssetId: asset,
    currentExpiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  return { ...order, artworkVersion: 1 };
}
test('a chosen file outlives news, can be attached after a change elsewhere, and shows a deletion at once', {
  timeout: 40000,
}, async (t) => {
  const { page, storage, choose, image, attachable } = await openUploader(t);
  // The uploader is open; the order meanwhile got a second placement with a logo.
  await choose('safe.svg');
  await image.waitFor();
  const back = '1829a06c-e8c5-40aa-9167-4fb47e443231';
  const primary = page.locator('.purchase-artwork-replacement-actions s-button[variant="primary"]');
  storage.order = { ...twoPlacements(back), cancelledAt: '2026-10-13T00:00:00.000Z' };
  await refreshPurchase(page);
  await settle(page);
  assert.equal(await canceled(page).count(), 0, 'news waits');
  assert.equal(await image.count(), 1);
  assert.ok(await attachable());
  // The newest version goes along, as this placement itself did not change.
  storage.attached = { status: 503, json: { error: 'UNAVAILABLE' } };
  await primary.click();
  await page.getByText('The artwork could not be attached.', { exact: false }).first().waitFor();
  assert.equal((storage.attachment as { expectedVersion: number }).expectedVersion, 1);

  // Closing the upload shows the news.
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await canceled(page).waitFor();

  // Again a chosen file; now the logo on the back is deleted.
  await page
    .getByRole('region', { name: 'Artwork Chest', exact: true })
    .getByRole('button', { name: 'Attach artwork', exact: true })
    .click();
  await choose('safe.svg');
  await image.waitFor();
  const download = page.getByRole('button', { name: 'Download file', exact: true });
  assert.equal(await download.count(), 1);
  const lost = structuredClone(storage.order);
  Object.assign(required(required(lost.groups[0]).placements[1]), { currentAssetId: null, currentExpiresAt: null });
  storage.order = { ...lost, artworkState: 'ERASED' };
  await refreshPurchase(page);
  await download.waitFor({ state: 'detached' });
  assert.equal(await image.count(), 1, 'the file for the other placement stays');
  assert.ok(await attachable());
});

test('a logo that the customer sent meanwhile is never overwritten unseen', { timeout: 20000 }, async (t) => {
  const { page, storage, choose, image } = await openUploader(t);
  await choose('safe.svg');
  await image.waitFor();
  const order = view();
  Object.assign(required(required(order.groups[0]).placements[0]), {
    currentAssetId: '1829a06c-e8c5-40aa-9167-4fb47e443231',
    currentExpiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  storage.order = { ...order, artworkVersion: 1, artworkState: 'READY' };
  storage.attached = { status: 409, json: { error: 'CONFLICT' } };
  const primary = page.locator('.purchase-artwork-replacement-actions s-button[variant="primary"]');
  const read = page.waitForResponse(
    (r) => r.request().method() === 'GET' && r.url().endsWith(`/purchases/v1/${id}?pixels=1`),
  );
  await primary.click();
  await page.getByText('Artwork changed. Reload the order page before continuing.', { exact: true }).first().waitFor();
  // The page reads the order by itself, and still sends the version that the merchant saw.
  await (await read).finished();
  await settle(page);
  await primary.click();
  await settle(page);
  assert.equal((storage.attachment as { expectedVersion: number }).expectedVersion, 0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await orderBadges(page).filter({ hasText: 'Artwork complete' }).waitFor();
});

test('open windows keep what they show until they close; a deletion and lost access show at once', {
  timeout: 60000,
}, async (t) => {
  const { page, base, orders, storage, open, pdf } = await openExports(t, 1);
  const order = required(orders[0]);
  const zip = page.getByRole('button', { name: 'Download ZIP', exact: true });
  const design = page.locator('[data-design-ready="true"]');
  const logo = page.getByRole('img', { name: 'Verified PNG Chest', exact: true });
  const first = <T extends { first(): T }>(locator: T) => locator.first();
  const windows = {
    'production sheet': [() => open('Production sheet'), pdf],
    'artwork ZIP': [() => open('Download artwork'), zip],
    'design preview': [() => first(page.getByRole('button', { name: 'View design', exact: true })).click(), design],
    'logo preview': [() => first(page.getByRole('button', { name: 'Preview artwork', exact: true })).click(), logo],
  } as const;
  for (const [name, [show, content]] of Object.entries(windows)) {
    await t.test(name, async () => {
      storage.denied = false;
      order.cancelledAt = null;
      await page.goto(`${base}/admin/orders/${id}`);
      await show();
      await content.waitFor();
      await refreshPurchase(page);
      await settle(page);
      assert.ok(await content.isVisible(), 'nothing changed');

      order.cancelledAt = '2026-10-13T00:00:00.000Z';
      order.artworkVersion++;
      await refreshPurchase(page);
      await settle(page);
      assert.ok(await content.isVisible(), 'stays with news');
      assert.equal(await canceled(page).count(), 0);
      await page.keyboard.press('Escape');
      await content.waitFor({ state: 'hidden' });
      await canceled(page).waitFor();

      // Deleted while the window is open.
      await show();
      await content.waitFor();
      const placement = required(required(order.groups[0]).placements[0]);
      const kept = { ...placement };
      Object.assign(placement, { currentAssetId: null, currentExpiresAt: null });
      await refreshPurchase(page);
      await content.waitFor({ state: 'hidden' });
      if (name === 'production sheet')
        await page.getByText('The order changed. Try again to prepare the latest sheet.', { exact: true }).waitFor();
      if (name === 'artwork ZIP')
        await page
          .getByText('An order changed. Prepare the latest files before downloading.', { exact: true })
          .waitFor();
      Object.assign(placement, kept);

      // Access is lost while news waits behind a window: the order must not come back.
      await page.goto(`${base}/admin/orders/${id}`);
      await show();
      await content.waitFor();
      order.cancelledAt = null;
      await refreshPurchase(page);
      await settle(page);
      storage.denied = true;
      await refreshPurchase(page);
      await page.getByText('Your Shopify identity or permission could not be verified.', { exact: false }).waitFor();
      await settle(page);
      assert.equal(await page.getByText('Purchased shirt', { exact: true }).count(), 0);
      assert.equal(await content.count(), 0);
    });
  }
});

test('the design preview opens after ten minutes on the page, with new photo links', { timeout: 20000 }, async (t) => {
  const { page, base, advance } = await openExports(t, 1);
  await page.goto(`${base}/admin/orders/${id}`);
  const trigger = page.getByRole('button', { name: 'View design', exact: true }).first();
  await trigger.waitFor();
  await advance(10 * 60_000);
  await trigger.click();
  await page.locator('[data-design-ready="true"]').waitFor();
  // So does the preview's own button, once the links of the open preview have ended.
  await advance(6 * 60_000);
  await page.getByRole('button', { name: 'Load preview', exact: true }).click();
  await page.locator('[data-design-ready="true"]').waitFor();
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/*/preview?history=1`, (route) => {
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
  const refreshedOriginal = page.waitForResponse((response) =>
    response.url().endsWith(`/${original}/preview?history=1`),
  );
  await refreshPurchase(page);
  // The open preview keeps its design until it closes. Reopen the current
  // design and explicitly select its retained purchased artwork.
  assert.deepEqual(await centerColor(), [220, 30, 30]);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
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
  const frontOriginal = page.waitForResponse((response) => response.url().endsWith(`/${original}/preview?history=1`));
  await page.getByRole('combobox', { name: 'View', exact: true }).selectOption('front');
  await (await frontOriginal).finished();
  await page.locator('[data-design-ready="true"]').waitFor();
  const variantOriginal = page.waitForResponse((response) => response.url().endsWith(`/${original}/preview?history=1`));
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, async (route) => {
    group.payloadExpiresAt = new Date(await page.evaluate(() => Date.now() + 4000)).toISOString();
    return route.fulfill({ json: current });
  });
  await page.route(`**/api/purchases/v1/${id}/artwork/${original}/preview?history=1`, async (route) => {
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/*/preview?history=1`, (route) => {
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${original}/preview?history=1`, async (route) => {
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
    predicate: (request) => request.url().endsWith(`/${original}/preview?history=1`),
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
  await page.route(`**/api/purchases/v1/${id}/artwork/${original}/preview?history=1`, (route) => {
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
  const { named, start } = await usageReports(page);
  await start('orders');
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
  for (const text of ['Jan', 'Jansen']) {
    await page.getByRole('searchbox').first().fill(text);
    await until(() => requests.at(-1)?.get('q') === text);
  }
  const choose = (list: string, value: string) =>
    page
      .locator(`s-choice-list[name="${list}"]`)
      .evaluate((element: HTMLElementTagNameMap['s-choice-list'], chosen) => {
        element.values = [chosen];
        element.dispatchEvent(new Event('change', { bubbles: true }));
      }, value);
  // While the list loads, it takes no other choice of order or date.
  const loaded = () =>
    page
      .locator('s-checkbox[accessibilitylabel="Select all shown orders"]:not([disabled])')
      .first()
      .waitFor({ state: 'attached' });
  await loaded();
  await choose('orders-date-sort', 'date-asc');
  await until(() => requests.at(-1)?.get('sort') === 'date-asc');
  await until(() => named('list_filtered').length === 2);
  assert.deepEqual(
    named('list_filtered'),
    ['artwork', 'search'].map((by) => ({ screen: 'orders', by })),
    'sorting is no filter',
  );
  await page.getByRole('searchbox').first().fill('');
  await until(() => requests.at(-1)?.has('q') === false);
  await loaded();
  await choose('orders-order-date', '7');
  await until(() => named('list_filtered').length === 3);
  assert.deepEqual(named('list_filtered')[2], { screen: 'orders', by: 'date' });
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
          originalTotalMinor: '9000',
          ...(!n && { currentTotalMinor: '2110' }),
          financialStatus: ['PAID', 'PARTIALLY_PAID', 'PARTIALLY_REFUNDED'][n % 3] as string,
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
  // The badges that a real order list of Shopify was seen to have.
  const badge = (column: string, text: string) =>
    page
      .locator(`td[data-column="${column}"]:visible s-badge`)
      .filter({ hasText: new RegExp(`^${text}$`) })
      .first()
      .evaluate((node: Element & { icon?: string; tone?: string }) => [node.icon, node.tone]);
  assert.deepEqual(await badge('fulfillment', 'Fulfilled'), ['enabled', 'auto']);
  assert.deepEqual(await badge('fulfillment', 'Partially fulfilled'), ['in-progress', 'warning']);
  assert.deepEqual(await badge('fulfillment', 'In progress'), ['in-progress', 'info']);
  assert.deepEqual(await badge('fulfillment', 'On hold'), ['incomplete', 'warning']);
  assert.deepEqual(await badge('fulfillment', 'Unfulfilled'), ['incomplete', 'caution']);
  assert.deepEqual(await badge('payment', 'Paid'), ['enabled', 'auto']);
  assert.deepEqual(await badge('payment', 'Partially paid'), ['in-progress', 'warning']);
  assert.deepEqual(await badge('payment', 'Partially refunded'), ['in-progress', 'auto']);
  // Shopify's total after an order edit; without an answer the recorded one.
  const totals = page.locator('td[data-column="total"]:visible');
  assert.deepEqual((await totals.allInnerTexts()).slice(0, 2), ['USD\u00a021.10', 'USD\u00a090.00']);
  // On a phone it is one of the labels, and an order without an answer leaves no gap.
  await page.setViewportSize({ width: 390, height: 844 });
  await cells.last().waitFor();
  assert.deepEqual(await cells.allInnerTexts(), Object.values(words));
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, async (r) => {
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: view() }));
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) =>
    unavailable ? r.fulfill({ status: 503, json: { error: 'Unavailable' } }) : r.fulfill({ json: current }),
  );
  await page.route(`**/api/purchases/v1/${id}/artwork/${asset}/download?metadata=1&place=*`, (r) =>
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
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (route) => route.fulfill({ json: current }));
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

test('the orders list names Insignia Pro for disabled exports only when the known plan lacks them', {
  timeout: 30000,
}, async (t) => {
  const { page, base } = await fixture(t, {
    INSIGNIA_M5_ENTITLEMENT_POLICY_JSON: JSON.stringify({ plans: [{ planHandle: 'insignia-pro' }] }),
  });
  let billing: { productionTools: boolean; logoLater?: boolean; code?: string } = {
    productionTools: false,
    logoLater: false,
  };
  await page.route(`${base}/api/admin/billing?for=orders`, (route) => route.fulfill({ json: billing }));
  await page.route(`${base}/api/purchases/v1?**`, (route) =>
    route.fulfill({ json: { version: 'm8-purchase-list-v1', items: [view('READY')], nextCursor: null } }),
  );
  const note =
    'Downloading production sheets and artwork for several orders at once is part of Insignia Pro. Each order’s own sheet and files are on every plan.';
  const hint = page.locator('s-paragraph').filter({ hasText: note });
  const link = page.locator('s-link[href="/admin/settings/billing"]');
  const noteId = 'orders-production-tools-note';
  const menu = () =>
    page.locator('s-app-nav > *').evaluateAll((links) => links.map((link) => link.getAttribute('data-admin-nav')));
  const billed = () => page.waitForResponse((response) => response.url().endsWith('/api/admin/billing?for=orders'));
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

  // Staff without product rights are told only this.
  billing = { productionTools: true, code: 'READ_PERMISSION_REQUIRED' };
  await page.addInitScript(() => {
    Object.assign((window as { shopify?: object }).shopify ?? {}, { config: { shop: 'one.myshopify.com' } });
  });
  await page.reload();
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().check();
  for (const name of ['Production sheets', 'Download artwork'])
    await page.locator('.orders-export-action button.admin-action-chip:enabled', { hasText: name }).waitFor();
  assert.deepEqual(await menu(), ['home', 'orders', 'settings']);

  // Pro: no note, and every menu link again.
  billing = { productionTools: true, logoLater: true };
  response = billed();
  await page.reload();
  await response;
  await page.getByRole('checkbox', { name: 'Select all shown orders' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await hint.count(), 0);
  assert.deepEqual(await menu(), ['home', 'products', 'orders', 'methods', 'settings']);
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
  let billing: { setupCopy: boolean; logoLater?: boolean } = { setupCopy: false, logoLater: false };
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
  billing = { setupCopy: false };
  await open();
  assert.equal(await copy.count(), 0);
  assert.equal(await link.count(), 0);
  assert.equal(await mobile.filter({ hasText: 'Copy setup' }).count(), 0);

  // Pro: the action is enabled and there is no hint.
  billing = { setupCopy: true, logoLater: true };
  await open();
  assert.equal(await copy.isEnabled(), true);
  assert.equal(await copy.getAttribute('aria-label'), 'Copy setup to products');
  assert.equal(await link.count(), 0);
  assert.equal(await mobile.filter({ hasText: '(Insignia Pro)' }).count(), 0);
});

test('an order offers staff only what their rights allow: view it, or add artwork too', {
  timeout: 40000,
}, async (t) => {
  const { page, base } = await fixture(t);
  const rights = {
    viewer: { canUploadArtwork: false, canShareCustomerArtwork: false },
    staff: { canUploadArtwork: true, canShareCustomerArtwork: true },
  };
  let person: keyof typeof rights = 'viewer';
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: { ...view(), ...rights[person] } }));
  const offered = async () => {
    await page.goto(`${base}/admin/orders/${id}`);
    await page.getByRole('region', { name: 'Artwork Chest', exact: true }).waitFor();
    return {
      upload: await page.getByRole('button', { name: 'Attach artwork', exact: true }).count(),
      link: await page.getByRole('button', { name: 'Copy customer upload link', exact: true }).count(),
      shopify: await shopifyButton(page).count(),
    };
  };
  assert.deepEqual(await offered(), { upload: 0, link: 0, shopify: 1 });
  person = 'staff';
  assert.deepEqual(await offered(), { upload: 1, link: 1, shopify: 1 });
});

test('the order says once when its files are deleted, with the first day', { timeout: 20000 }, async (t) => {
  const { page, base } = await fixture(t);
  await page.setViewportSize({ width: 1280, height: 1100 });
  const days = (count: number) => new Date(Date.now() + count * 86400000).toISOString();
  const order = view();
  const group = required(order.groups[0]);
  const placement = {
    ...required(group.placements[0]),
    currentAssetId: '0829a06c-e8c5-40aa-9167-4fb47e443231',
    currentExpiresAt: days(20),
  };
  order.groups = [
    { ...group, payloadExpiresAt: days(40), placements: [placement, { ...placement, id: 'back' }] },
    {
      ...group,
      index: 1,
      payloadExpiresAt: days(40),
      placements: [
        { ...placement, currentExpiresAt: '2026-10-12T12:00:00Z' },
        { ...placement, id: 'back', currentExpiresAt: days(12) },
      ],
    },
  ];
  await page.route(`**/api/purchases/v1/${id}{,?*}`, (r) => r.fulfill({ json: order }));
  await page.goto(`${base}/admin/orders/${id}`);
  const line = page.locator('[data-files-until]');
  await line.waitFor();
  assert.equal(await line.count(), 1);
  const day = (count: number) =>
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(days(count)));
  assert.equal((await line.innerText()).trim(), `Files available until ${day(12)}`);
  assert.equal(
    await page
      .locator('s-banner')
      .filter({ hasText: /delete/i })
      .count(),
    0,
  );
  Object.assign(required(order.groups[1]?.placements[1]), { currentExpiresAt: days(6) });
  await page.reload();
  await page.getByText(`Files are deleted on ${day(6)}. Download what you still need.`, { exact: true }).waitFor();
});
