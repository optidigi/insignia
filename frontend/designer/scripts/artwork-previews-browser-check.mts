import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import type { ArtworkPreviewFixture } from './fixtures/artwork-previews.tsx';

declare global {
  interface Window {
    fixture: ArtworkPreviewFixture;
    probes: string[];
  }
}
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
  'base64',
);
let origin: string;
let vite: ViteDevServer | undefined;
let cacheDir: string;
let browser: Browser;
before(async () => {
  // Concurrent suites must not replace each other's optimized dependency cache.
  cacheDir = await mkdtemp(join(tmpdir(), 'insignia-artwork-previews-'));
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir,
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'error',
  });
  await vite.listen();
  origin = vite.resolvedUrls?.local[0]?.replace(/\/$/, '') ?? '';
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  await vite?.close();
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function withDesigner(
  run: (page: Page) => Promise<void>,
  options: { expiresInMs?: number; missingPhotos?: string; frontUrl?: string; keepsDesign?: boolean } = {},
) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5_000);
  try {
    if (options.expiresInMs) await page.clock.install();
    await page.route('https://photos.test/**', (route) =>
      options.missingPhotos && route.request().url().includes(options.missingPhotos)
        ? route.abort()
        : route.fulfill({ contentType: 'image/png', body: PIXEL }),
    );
    await page.addInitScript(() => {
      window.probes = [];
      const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
      window.Image = class extends Image {
        override set src(value: string) {
          window.probes.push(value.replace('https://photos.test/', ''));
          source?.set?.call(this, value);
        }
      };
    });
    const { expiresInMs = 0, frontUrl = '', keepsDesign } = options;
    await page.goto(
      `${origin}/scripts/fixtures/artwork-previews.html?${new URLSearchParams({ expiresInMs: `${expiresInMs}`, frontUrl, ...(keepsDesign && { keepsDesign: '' }) })}`,
    );
    await page.locator('.app').waitFor();
    await run(page);
  } finally {
    await page.close();
  }
}
const renewals = (page: Page) => page.evaluate(() => window.fixture.renewals.map((renewal) => renewal.id));
const renewAll = (page: Page) =>
  page.evaluate(() => {
    for (const { id, resolve } of window.fixture.renewals)
      resolve({ ...window.fixture.artwork(id), previewExpiresAt: new Date(Date.now() + 300_000).toISOString() });
  });
const showView = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Product view', exact: true }).getByRole('button', { name }).click();

test('only artwork the buyer can see gets a new preview when its own expires, and only once', async () => {
  await withDesigner(
    async (page) => {
      await page.clock.runFor(58_000);
      assert.deepEqual(await renewals(page), []);
      await page.clock.runFor(5_000);
      assert.deepEqual(await renewals(page), ['front-art'], 'the artwork on the other view is left alone');
      await showView(page, 'Back');
      await page.clock.runFor(100);
      assert.deepEqual(await renewals(page), ['front-art', 'back-art']);
      await showView(page, 'Front');
      await page.clock.runFor(1_000);
      assert.deepEqual(await renewals(page), ['front-art', 'back-art'], 'a renewal in flight is not repeated');
      await renewAll(page);
      await page.clock.runFor(290_000);
      assert.equal((await renewals(page)).length, 2, 'fresh previews wait for their own expiry');
      await page.locator('.artwork-choice').first().click();
      await page.getByRole('dialog').waitFor();
      await page.clock.runFor(100);
      assert.deepEqual((await renewals(page)).slice(2), ['spare-art'], 'the artwork dialog shows every artwork');
    },
    { expiresInMs: 60_000 },
  );
});

test('an artwork image that does not load holds the step until a renewal or another URL replaces it', async () => {
  const renewed = async (page: Page) => {
    await page.clock.runFor(61_000);
    await renewAll(page);
  };
  const chosenAgain = async (page: Page) => {
    await page.locator('.artwork-choice').first().click();
    await page.getByRole('dialog').locator('.artwork-file button').first().click();
  };
  for (const recover of [renewed, chosenAgain])
    await withDesigner(
      async (page) => {
        await page.locator('.inline-artwork__fallback').waitFor();
        await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
        assert.equal(await page.locator('.app').getAttribute('data-step'), '0');
        await recover(page);
        await page.locator('.inline-artwork img').waitFor();
        await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
        await page.locator('.app[data-step="1"]').waitFor();
      },
      { expiresInMs: 60_000, frontUrl: 'https://photos.test/broken-art.png', missingPhotos: 'broken-art' },
    );
});

test('a Designer behind a host dialog or closed stops renewing and uploading, and renews again when it is back', async () => {
  for (const away of [{ suspended: true }, { isOpen: false }])
    await withDesigner(
      async (page) => {
        await page.clock.runFor(61_000);
        assert.deepEqual(await renewals(page), ['front-art']);
        await page.evaluate((props) => window.fixture.show(props), away);
        await page.waitForFunction(() => window.fixture.renewals[0]?.signal.aborted);
        await page.clock.runFor(60_000);
        assert.equal((await renewals(page)).length, 1);
        await page.evaluate(() => window.fixture.show({}));
        await page.clock.runFor(100);
        assert.deepEqual(await renewals(page), ['front-art', 'front-art']);
        await page.locator('.artwork-choice').first().click();
        const logo = { name: 'logo.png', mimeType: 'image/png', buffer: PIXEL };
        await page.getByRole('dialog').locator('input[type=file]').setInputFiles(logo);
        await page.waitForFunction(() => window.fixture.uploads[0]?.signal.aborted === false);
        await page.evaluate((props) => window.fixture.show(props), away);
        await page.waitForFunction(() => window.fixture.uploads[0]?.signal.aborted);
      },
      { expiresInMs: 60_000 },
    );
});

test('a renewal that gave up is asked for again when the buyer is back online or on the tab', async () => {
  await withDesigner(
    async (page) => {
      await page.clock.runFor(61_000);
      const giveUp = () =>
        page.evaluate(() => window.fixture.renewals.at(-1)?.reject({ status: 429, retryAfter: 3_600 }));
      const asked = async () => (await renewals(page)).filter((id) => id === 'front-art').length;
      await giveUp();
      await showView(page, 'Back');
      await showView(page, 'Front');
      await page.clock.runFor(120_000);
      assert.equal(await asked(), 1, 'looking at it again does not ask again');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.clock.runFor(100);
      assert.equal(await asked(), 2);
      await giveUp();
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.clock.runFor(100);
      assert.equal(await asked(), 3);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.clock.runFor(100);
      assert.equal(await asked(), 4);
      const aborted = await page.evaluate(() => window.fixture.renewals.slice(-2).map(({ signal }) => signal.aborted));
      assert.deepEqual(aborted, [true, false]);
      await renewAll(page);
      await page.locator('.inline-artwork img').waitFor();
    },
    { expiresInMs: 60_000 },
  );
});

test('the photos behind movable artwork are measured once per colour, without those of fixed placements', async () => {
  await withDesigner(async (page) => {
    await page.locator('.inline-artwork img').waitFor();
    assert.deepEqual(await page.evaluate(() => window.probes), ['white-front.png']);
    await showView(page, 'Back');
    await showView(page, 'Front');
    assert.deepEqual(await page.evaluate(() => window.probes), ['white-front.png'], 'another view measures nothing');
    await page.getByRole('button', { name: 'Choose Navy', exact: true }).click();
    await page.waitForFunction(() => window.probes.length > 1);
    assert.deepEqual((await page.evaluate(() => window.probes)).slice(1), ['navy-front.png']);
    assert.deepEqual(await page.evaluate(() => window.fixture.failures), []);
  });
});

test('a photo that does not load is reported, replaces the preview with a message and holds the step', async () => {
  await withDesigner(
    async (page) => {
      const message = page.locator('.garment-stage').getByRole('status');
      await message.waitFor();
      assert.equal(await message.innerText(), 'A selected preview could not load. Choose another option.');
      assert.equal(await page.locator('.inline-artwork').count(), 0, 'no artwork is placed on a missing photo');
      const failures = await page.evaluate(() => window.fixture.failures);
      assert.deepEqual([...new Set(failures)], ['https://photos.test/white-front.png']);
      await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
      assert.equal(await page.locator('.app').getAttribute('data-step'), '0');
      await page.getByRole('button', { name: 'Choose Navy', exact: true }).click();
      await page.locator('.inline-artwork img').waitFor();
      await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
      await page.locator('.app[data-step="1"]').waitFor();
    },
    { missingPhotos: 'white-front' },
  );
});

test('a photo that fails while it is only measured is reported once and stays unavailable', async () => {
  await withDesigner(
    async (page) => {
      const failures = () => page.evaluate(() => window.fixture.failures);
      await showView(page, 'Back');
      await page.getByRole('button', { name: 'Choose Navy', exact: true }).click();
      await page.waitForFunction(() => window.fixture.failures.length);
      await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
      assert.equal(await page.locator('.app').getAttribute('data-step'), '0');
      await showView(page, 'Front');
      await page.locator('.garment-stage').getByRole('status').waitFor();
      assert.deepEqual(await failures(), ['https://photos.test/navy-front.png'], 'it is not loaded again to be shown');
    },
    { missingPhotos: 'navy-front' },
  );
});

test('the artwork dialog announces each phase of an upload and keeps the keyboard where the buyer needs it', async () => {
  await withDesigner(async (page) => {
    const opener = page.locator('.artwork-choice').first();
    await opener.press('Enter');
    const dialog = page.getByRole('dialog');
    const zone = dialog.locator('.upload-zone');
    const focusReaches = (text: string) =>
      page.waitForFunction((expected) => document.activeElement?.textContent === expected, text);
    const drag = (type: 'dragover' | 'dragleave' | 'drop') =>
      zone.evaluate((element, event) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(['x'], 'logo.png', { type: 'image/png' }));
        element.dispatchEvent(new DragEvent(event, { bubbles: true, cancelable: true, dataTransfer }));
      }, type);
    const progress = (phase: 'uploading' | 'processing') =>
      page.evaluate((value) => window.fixture.uploads.at(-1)?.progress?.(value), phase);

    await drag('dragover');
    await dialog.locator('.upload-zone.dragging').waitFor();
    await drag('dragleave');
    await dialog.locator('.upload-zone:not(.dragging)').waitFor();
    await drag('dragover');
    await drag('drop');
    const phase = zone.locator('[aria-live="polite"]');
    await phase.filter({ hasText: 'Opening file' }).waitFor();
    assert.equal(await zone.getAttribute('class'), 'upload-zone is-uploading  ');
    await progress('uploading');
    await phase.filter({ hasText: 'Uploading artwork' }).waitFor();
    await progress('processing');
    await phase.filter({ hasText: 'Checking artwork' }).waitFor();
    await drag('drop');
    assert.equal(await page.evaluate(() => window.fixture.uploads.length), 1, 'a second file waits for the first');

    await dialog.getByRole('button', { name: 'Cancel upload', exact: true }).press('Enter');
    await focusReaches('browse files');
    assert.equal(await page.evaluate(() => window.fixture.uploads[0]?.signal.aborted), true);

    await dialog.locator('input[type=file]').setInputFiles({ name: 'crest.png', mimeType: 'image/png', buffer: PIXEL });
    await phase.waitFor();
    assert.equal(await dialog.locator('input[type=file]').inputValue(), '', 'the same file can be chosen again');
    await progress('uploading');
    await page.evaluate(() => window.fixture.uploads.at(-1)?.reject({ status: 503 }));
    await zone.getByRole('alert').waitFor();
    await focusReaches('Try again');

    await page.keyboard.press('Enter');
    await phase.waitFor();
    assert.deepEqual(await page.evaluate(() => window.fixture.uploads.map((upload) => upload.name)), [
      'logo.png',
      'crest.png',
      'crest.png',
    ]);
    await page.keyboard.press('Escape');
    await focusReaches('Keep uploading');
    assert.equal(await dialog.getAttribute('aria-describedby'), 'close-dialog-help');
    assert.ok((await dialog.innerText()).includes('crest'), 'the question names the file');
    await page.keyboard.press('Enter');
    await focusReaches('Cancel upload');
    assert.equal(await page.evaluate(() => window.fixture.uploads.at(-1)?.signal.aborted), false);
    await progress('uploading');
    await page.evaluate(() => window.fixture.uploads.at(-1)?.reject({ status: 503 }));
    await focusReaches('Try again');
    await page.keyboard.press('Enter');
    await phase.waitFor();
    await page.evaluate(() => window.fixture.uploads.at(-1)?.resolve(window.fixture.artwork('crest')));
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.classList.contains('artwork-choice'));
  });
});

const unloadAsks = (page: Page) =>
  page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

test('a host that keeps the design starts in its colour, follows it and is never asked about closing', async () => {
  await withDesigner(
    async (page) => {
      await page.locator('.color-label', { hasText: 'Navy' }).waitFor();
      const notice = page.getByRole('status').filter({ hasText: 'Example prices' });
      await page.setViewportSize({ width: 320, height: 700 });
      await notice.evaluate((element) => {
        element.textContent = 'Example prices of a shop that does not exist';
      });
      const [name, header] = await Promise.all([
        page.getByRole('heading', { level: 1 }).boundingBox(),
        page.locator('.app-header').boundingBox(),
      ]);
      const [below, steps] = await Promise.all([notice.boundingBox(), page.locator('.steps').boundingBox()]);
      assert.ok(name && header && below && steps);
      assert.ok(name.y >= header.y + 4 && below.y + below.height <= steps.y, 'the notice fits between name and steps');
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.getByRole('button', { name: 'Choose White', exact: true }).click();
      await page.locator('.color-label', { hasText: 'White' }).waitFor();
      await page.waitForFunction(() => window.fixture.colors.join() === 'navy,white');
      await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
      await page.locator('input[inputmode=numeric]').first().fill('4');
      assert.equal(await unloadAsks(page), false);
      await page.getByRole('button', { name: 'Close customizer', exact: true }).click();
      await page.waitForFunction(() => window.fixture.closed === 1);
    },
    { keepsDesign: true },
  );
});

test('without those settings the first colour shows, without a notice, and closing asks', async () => {
  await withDesigner(async (page) => {
    await page.locator('.color-label', { hasText: 'White' }).waitFor();
    assert.equal(await page.locator('.admin-preview-omitted').count(), 0);
    await page.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    await page.locator('input[inputmode=numeric]').first().fill('4');
    assert.equal(await unloadAsks(page), true);
    await page.getByRole('button', { name: 'Close customizer', exact: true }).click();
    await page.getByRole('heading', { name: 'Close without adding to cart?', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.fixture.closed), 0);
  });
});
