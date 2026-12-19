import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { type TestContext, test } from 'node:test';
import { build } from 'esbuild';
import { type Browser, type BrowserType, chromium, firefox, type Page } from 'playwright';
import { serverPort } from './support.mts';

const config = {
  id: 'close-product',
  name: 'Shirt',
  description: 'Shirt',
  storeName: 'Store',
  productName: 'Shirt',
  productDescription: 'Shirt',
  basePrice: 1000,
  currency: 'USD',
  locale: 'en',
  preview: 'photo',
  maxQuantity: 100,
  artworkLater: false,
  sizes: [{ id: 'small', label: 'Small' }],
  colors: [
    {
      id: 'white',
      name: 'White',
      availableSizeIds: ['small'],
      images: {
        front:
          'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"%3E%3Crect width="1000" height="1000" fill="white"/%3E%3C/svg%3E',
      },
    },
  ],
  variantMatrix: [{ rowId: 'white', columnId: 'small', variantId: '101', available: true }],
  views: [{ id: 'front', label: 'Front', illustration: 'front' }],
  positions: [
    {
      id: 'chest',
      name: 'Chest',
      view: 'front',
      x: 50,
      y: 50,
      width: 20,
      dimensions: [10],
      sizePrices: [0],
      price: 0,
      methodIds: ['print'],
    },
  ],
  methods: [{ id: 'print', label: 'Print', surcharge: 0 }],
};

let sources: Promise<[string, string]> | undefined;
// The real host module and the source frame, built once for every case.
const buildSources = () =>
  (sources ??= Promise.all([
    build({
      entryPoints: [new URL('../src/designer/frame-host.ts', import.meta.url).pathname],
      bundle: true,
      write: false,
      loader: { '.css': 'text' },
      format: 'esm',
      platform: 'browser',
    }),
    build({
      entryPoints: [new URL('../src/designer/frame.tsx', import.meta.url).pathname],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      define: { 'import.meta.env.DEV': 'false' },
      jsx: 'automatic',
      jsxImportSource: 'preact',
      loader: { '.css': 'text' },
      logLevel: 'error',
    }),
  ]).then(([host, frame]) => [
    host.outputFiles[0]?.text ?? '',
    // Registered before the Designer's own handlers: a test can make a loaded frame stop answering,
    // or answer a close request only after a delay (a busy main thread).
    `window.addEventListener('message',(event)=>{if(window.insigniaUnresponsive)event.stopImmediatePropagation();else if(window.insigniaCloseDelay&&event.isTrusted&&event.data?.type==='insignia:designer:request-close'){event.stopImmediatePropagation();setTimeout(()=>window.dispatchEvent(new MessageEvent('message',{data:event.data,origin:event.origin,source:event.source})),window.insigniaCloseDelay)}});\n${frame.outputFiles[0]?.text ?? ''}`,
  ]));

async function openDesignerPage(t: TestContext, engine: BrowserType, { needsArtwork = false } = {}) {
  const [host, frameSource] = await buildSources();
  const product = needsArtwork ? { ...config, positions: [{ ...config.positions[0], name: 'Placement 1' }] } : config;
  const previewUrl = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/%3E';
  const html = `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.designerClosed=0;
 const needsArtwork = ${needsArtwork};
 const previewUrl = ${JSON.stringify(previewUrl)};
 window.openDesigner = () => {
   window.liveFrame = createDesignerFrame({
     config: ${JSON.stringify(product)},
     locale: 'en',
     initialPrints: [{ id: 'chest', method: 'print', size: 0, artworkId: needsArtwork ? null : 'asset' }],
     initialArtworks: needsArtwork ? [] : [{ id: 'asset', name: 'Logo.png', url: previewUrl, width: 100, height: 100 }],
     ports: {
       artwork: {
         upload(file, request) {
           if (needsArtwork) {
             return Promise.resolve({ id: 'uploaded', name: file.name, url: previewUrl, width: 100, height: 100 });
           }
           request.onProgress?.('uploading');
           window.uploadSignal = request.signal;
           return new Promise((resolve, reject) => {
             request.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
           });
         },
       },
       cart: { commit: () => new Promise(() => {}) },
     },
     onClose() { window.designerClosed++; },
   });
 };
 window.openDesigner();
 </script></body></html>`;
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture.test').pathname;
      if (path === '/' || path === '/products/shirt') {
        response.setHeader('Content-Type', 'text/html');
        response.end(html);
      } else if (path === '/host.js' || path === '/insignia-designer-frame.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(path === '/host.js' ? host : frameSource);
      } else if (path === '/insignia-designer.css') {
        response.setHeader('Content-Type', 'text/css');
        response.end(await readFile(new URL(`../dist${path}`, import.meta.url)));
      } else {
        response.statusCode = 404;
        response.end();
      }
    })().catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser: Browser | undefined;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
  browser = await engine.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${serverPort(server)}/products/shirt`);
  return page;
}

test('Browse files keeps the artwork dialog open when the chooser is cancelled and lets buyers retry', async (t) => {
  const page = await openDesignerPage(t, chromium, { needsArtwork: true });
  const frame = page.frameLocator('dialog > iframe');
  const artworkDialog = frame.getByRole('dialog', { name: 'Artwork for Placement 1' });
  const browse = artworkDialog.getByRole('button', { name: 'browse files', exact: true });
  await frame.getByRole('button', { name: 'Choose artwork', exact: true }).click();
  await artworkDialog.waitFor();

  const [firstChooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 5000 }), browse.click()]);
  // Playwright intercepts the chooser. Replay the browser's bubbling event for dismissing it.
  await firstChooser.element().dispatchEvent('cancel', { bubbles: true, cancelable: false, composed: false });
  assert.equal(await artworkDialog.isVisible(), true, 'cancelling the file picker must leave the uploader open');

  const [retryChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    browse.press('Enter'),
  ]);
  await retryChooser.setFiles({
    name: 'Logo.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>',
    ),
  });
  await artworkDialog.waitFor({ state: 'detached' });
  await frame.getByRole('button', { name: 'Logo.svg Change', exact: true }).waitFor();
});

// Focus can leave the srcdoc document (for example Shift+Tab out of the frame).
// Programmatic focus is not user activation, as with repeated Escape presses.
const focusHostDialog = (page: Page) =>
  page.waitForFunction(() => {
    const dialog = document.querySelector('dialog');
    if (!dialog) return false;
    // Firefox can ignore one programmatic focus while its child frame owns focus.
    dialog.tabIndex = -1;
    window.focus();
    dialog.focus();
    return document.activeElement === dialog && !dialog.querySelector('iframe')?.contentDocument?.hasFocus();
  });

for (const engine of [chromium, firefox])
  test(`${engine.name()}: Escape routes every close through the close and upload decisions`, async (t) => {
    const page = await openDesignerPage(t, engine);
    const frame = page.frameLocator('dialog > iframe');
    await frame.locator('.app').waitFor({ timeout: 10000 });
    const closeQuestion = frame.getByRole('heading', { name: 'Close customization?', exact: true });
    const uploadQuestion = frame.getByRole('heading', { name: 'Cancel this upload?', exact: true });
    // The Designer finishes each step on a later frame: it takes entry focus when it opens, a question
    // moves focus to its safe button, and closing a question or a nested dialog returns focus to where the
    // buyer was (#478). A key press or a focus move made before that lands races the Designer's own focus.
    // On a slow runner it took focus back from the host dialog, so Escape went into the Designer instead of
    // its close question, or it moved focus off the button the test had just chosen. Wait for the focus.
    const designerFocused = () => frame.locator('.app:focus').waitFor();
    const questionFocused = () => frame.locator('[data-keep-editing]:focus').waitFor();
    const hostState = () =>
      page.evaluate(() => ({
        open: document.querySelector('dialog')?.open,
        closed: Reflect.get(window, 'designerClosed'),
        aborted: Reflect.get(window, 'uploadSignal')?.aborted ?? null,
      }));
    await designerFocused();
    // Edited design, focus inside the Designer: Escape asks, Escape again keeps editing.
    await frame.locator('h1').click();
    await page.keyboard.press('Escape');
    await closeQuestion.waitFor();
    await frame
      .getByText(
        'Your design stays available while this page is open. A saved draft may also be available when you return. Closing won’t change your cart.',
        { exact: true },
      )
      .waitFor({ timeout: 2000 });
    await questionFocused();
    await page.keyboard.press('Escape');
    await closeQuestion.waitFor({ state: 'detached' });
    await designerFocused();

    // Focus on the host dialog: every Escape asks, never a native close.
    for (let attempt = 1; attempt <= 2; attempt++) {
      await focusHostDialog(page);
      await page.keyboard.press('Escape');
      await closeQuestion.waitFor({ timeout: 2000 }).catch(() => undefined);
      assert.deepEqual(
        { ...(await hostState()), asked: await closeQuestion.isVisible() },
        { open: true, closed: 0, aborted: null, asked: true },
        `host Escape ${attempt}`,
      );
      await questionFocused();
      await page.keyboard.press('Escape');
      await closeQuestion.waitFor({ state: 'detached' });
    }

    // Focus on the host <body> (outside the dialog): a native close request must still ask.
    const focusHostBody = () =>
      page.waitForFunction(() => {
        (document.activeElement as HTMLElement | null)?.blur();
        window.focus();
        return (
          document.activeElement === document.body && !document.querySelector('iframe')?.contentDocument?.hasFocus()
        );
      });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await focusHostBody();
      await page.keyboard.press('Escape');
      await closeQuestion.waitFor({ timeout: 2000 }).catch(() => undefined);
      assert.deepEqual(
        { ...(await hostState()), asked: await closeQuestion.isVisible() },
        { open: true, closed: 0, aborted: null, asked: true },
        `body Escape ${attempt}`,
      );
      await questionFocused();
      await page.keyboard.press('Escape');
      await closeQuestion.waitFor({ state: 'detached' });
    }

    // A rejected upload's error stays in the upload dialog. Escape, a native dialog close
    // request and a host close request all close the nested dialog first.
    for (const route of ['keyboard', 'dialog', 'host'] as const) {
      await frame.locator('#artwork-chest').click();
      await frame
        .locator('input[type=file]')
        .setInputFiles({ name: 'doc.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF') });
      await frame.getByText('Choose a PNG, JPG or SVG image.').waitFor();
      if (route === 'keyboard') await page.keyboard.press('Escape');
      else if (route === 'dialog')
        await frame.locator('.artwork-dialog').evaluate((dialog) => (dialog as HTMLDialogElement).requestClose());
      else await page.locator('dialog').first().dispatchEvent('cancel');
      await frame.locator('.artwork-dialog').waitFor({ state: 'detached', timeout: 2000 });
      await frame.locator('#artwork-chest:focus').waitFor();
      assert.equal(await closeQuestion.count(), 0, `nested dialog first: ${route}`);
      if (route === 'keyboard') {
        await frame.getByRole('button', { name: 'Close customizer', exact: true }).focus();
        await page.keyboard.press('Enter');
      } else await page.locator('dialog').first().dispatchEvent('cancel');
      await closeQuestion.waitFor({ timeout: 2000 });
      await questionFocused();
      assert.equal(await frame.getByText('Choose a PNG, JPG or SVG image.').count(), 0, `stale upload error: ${route}`);
      await page.keyboard.press('Escape');
      await closeQuestion.waitFor({ state: 'detached' });
    }

    // Unfinished upload: Escape and a host close request both ask about the upload first
    // and keep it running until the customer cancels it. The port reports the uploading phase and never
    // settles: the Designer's 30 s check timeout belongs to the processing phase, and a stalled runner
    // could otherwise reach it in the middle of this test and fail the upload itself.
    await frame.locator('#artwork-chest').click();
    await frame
      .locator('input[type=file]')
      .setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from('png') });
    await frame.getByText('Uploading artwork…', { exact: true }).waitFor();
    for (const route of ['keyboard', 'host'] as const) {
      if (route === 'keyboard') await page.keyboard.press('Escape');
      else await page.locator('dialog').first().dispatchEvent('cancel');
      await uploadQuestion.waitFor({ timeout: 2000 });
      await questionFocused();
      assert.deepEqual(await hostState(), { open: true, closed: 0, aborted: false }, route);
      await page.keyboard.press('Escape');
      await uploadQuestion.waitFor({ state: 'detached' });
      await frame.getByText('Uploading artwork…', { exact: true }).waitFor();
    }
    await page.locator('dialog').first().dispatchEvent('cancel');
    await uploadQuestion.waitFor({ timeout: 2000 });
    await questionFocused();
    await frame.getByRole('button', { name: 'Cancel upload', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => Reflect.get(window, 'uploadSignal')?.aborted === true);
    // Cancelling the upload closes its dialog; the next host request asks about the customizer.
    await frame.locator('.artwork-dialog').waitFor({ state: 'detached' });
    assert.equal((await hostState()).closed, 0);
    await page.locator('dialog').first().dispatchEvent('cancel');
    await closeQuestion.waitFor({ timeout: 2000 });
    await questionFocused();
    await frame.getByRole('button', { name: 'Close customization', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => Reflect.get(window, 'designerClosed') === 1);
    assert.deepEqual(await hostState(), { open: false, closed: 1, aborted: true });
    assert.equal(await page.evaluate(() => document.documentElement.style.overflow), '');
  });

// The host's CLOSE_ACKNOWLEDGEMENT_DEADLINE_MS, used as is.
const closeDeadline = 3000;

const hostOutcome = (page: Page) =>
  page.evaluate(() => ({
    dialogs: document.querySelectorAll('dialog').length,
    open: document.querySelector('dialog')?.open ?? false,
    frames: document.querySelectorAll('iframe').length,
    closed: Reflect.get(window, 'designerClosed'),
    overflow: document.documentElement.style.overflow,
  }));

for (const engine of [chromium, firefox])
  test(`${engine.name()}: a Designer frame that stops responding after load still closes (#368)`, async (t) => {
    const page = await openDesignerPage(t, engine);
    const frame = page.frameLocator('dialog > iframe');
    // The loaded frame's script stops answering: no message reaches its handlers any more.
    const stopResponding = async () => {
      // Its opening focus would otherwise take focus back from the host dialog.
      await frame.locator('.app:focus, .skip-link:focus').waitFor({ timeout: 10000 });
      await page.evaluate(() => {
        const window = document.querySelector('iframe')?.contentWindow;
        if (window) Reflect.set(window, 'insigniaUnresponsive', true);
      });
    };
    const closes = [
      ['Escape', () => focusHostDialog(page).then(() => page.keyboard.press('Escape'))],
      ['outer cancel', () => page.locator('dialog').first().dispatchEvent('cancel')],
    ] as const;
    for (const [index, [route, requestClose]] of closes.entries()) {
      if (index) await page.evaluate(() => Reflect.get(window, 'openDesigner')());
      await stopResponding();
      assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden', route);
      await requestClose();
      await page
        .waitForFunction((closed) => Reflect.get(window, 'designerClosed') === closed, index + 1, {
          timeout: closeDeadline + 5000,
        })
        .catch(() => undefined);
      assert.deepEqual(
        await hostOutcome(page),
        { dialogs: 0, open: false, frames: 0, closed: index + 1, overflow: '' },
        route,
      );
    }
  });

for (const engine of [chromium, firefox])
  test(`${engine.name()}: a responsive Designer keeps its close question open without a forced close`, async (t) => {
    const page = await openDesignerPage(t, engine);
    const frame = page.frameLocator('dialog > iframe');
    await frame.locator('.app').waitFor({ timeout: 10000 });
    const closeQuestion = frame.getByRole('heading', { name: 'Close customization?', exact: true });
    const routes = [
      ['Escape', () => focusHostDialog(page).then(() => page.keyboard.press('Escape'))],
      ['outer cancel', () => page.locator('dialog').first().dispatchEvent('cancel')],
    ] as const;
    for (const [route, requestClose] of routes) {
      await requestClose();
      await closeQuestion.waitFor({ timeout: 2000 });
      // Well past the unresponsive-frame deadline: the buyer may take as long as they like.
      await page.waitForTimeout(closeDeadline + 500);
      assert.deepEqual(
        { ...(await hostOutcome(page)), asked: await closeQuestion.isVisible() },
        { dialogs: 1, open: true, frames: 1, closed: 0, overflow: 'hidden', asked: true },
        route,
      );
      await page.keyboard.press('Escape');
      await closeQuestion.waitFor({ state: 'detached' });
    }
  });

for (const engine of [chromium, firefox])
  test(`${engine.name()}: a busy Designer that acknowledges inside the deadline is not force-closed`, async (t) => {
    const page = await openDesignerPage(t, engine);
    const frame = page.frameLocator('dialog > iframe');
    await frame.locator('.app').waitFor({ timeout: 10000 });
    const closeQuestion = frame.getByRole('heading', { name: 'Close customization?', exact: true });
    // The frame handles the close request (and acknowledges it) two thirds into the deadline.
    await page.evaluate(
      (delay) => {
        const window = document.querySelector('iframe')?.contentWindow;
        if (window) Reflect.set(window, 'insigniaCloseDelay', delay);
      },
      (closeDeadline * 2) / 3,
    );
    await focusHostDialog(page);
    await page.keyboard.press('Escape');
    await closeQuestion.waitFor({ timeout: closeDeadline + 2000 });
    await page.waitForTimeout(closeDeadline);
    assert.deepEqual(
      { ...(await hostOutcome(page)), asked: await closeQuestion.isVisible() },
      { dialogs: 1, open: true, frames: 1, closed: 0, overflow: 'hidden', asked: true },
    );
  });
