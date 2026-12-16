import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { BuyerConfig } from '../src/buyer.ts';
import { serverPort } from './support.mts';

const source: BuyerConfig = {
  version: 'm7-config-v1',
  productId: '111',
  revisionId: 'x-revision',
  contentHash: 'a'.repeat(64),
  title: 'Shirt',
  shopCurrency: 'USD',
  methods: [{ id: 'print', label: 'Print' }],
  placements: [
    { id: 'front', label: 'Front', allowedMethodIds: ['print'], allowedStepIds: ['small'], logoLaterAllowed: true },
  ],
  steps: [{ id: 'small', label: 'Small' }],
  options: [],
  variants: [
    {
      id: '101',
      label: 'X',
      available: true,
      selectedOptions: [{ name: 'Title', value: 'Default Title' }],
      baseUnitMinor: '1000',
    },
  ],
  geometry: {
    version: 'm5-geometry-v1',
    views: [
      {
        id: 'front',
        image: { revisionId: 'x-photo', width: 1000, height: 1000 },
        variantImages: [],
        placements: [{ id: 'front', rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 } }],
      },
    ],
    steps: [{ id: 'small', widthFraction: 0.5, heightFraction: 0.5, physicalMm: { width: 100, height: 100 } }],
  },
  imageUrls: { 'x-photo': 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/%3E' },
  decorationPrices: [{ placementId: 'front', methodId: 'print', stepId: 'small', minor: '500' }],
  ready: true,
};

test('after the buyer changes language, a Designer the controller shows again reads that language', {
  timeout: 120_000,
}, async (t) => {
  // As the storefront build resolves it: English bundled, every other language loaded on demand.
  const compiled = await build({
    entryPoints: [new URL('../src/designer/controller.ts', import.meta.url).pathname],
    bundle: true,
    write: false,
    loader: { '.css': 'text' },
    platform: 'browser',
    format: 'esm',
    conditions: ['insignia-lazy-customer-locales'],
  });
  const script = compiled.outputFiles[0];
  assert(script);
  const html = `<!doctype html><html lang="en"><script type="module">import{mountLiveDesigner}from'/controller.js';window.controller=await mountLiveDesigner({source:${JSON.stringify(source)},proxyBase:'/apps/insignia',cartRoot:'/',country:'US',marketId:'42',locale:'en',storeName:'Store',repair:false,storage:sessionStorage,onClose(){},onError(){},isCurrent:()=>true});</script></html>`;
  let stylesheetReads = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (path === '/') {
        response.setHeader('Content-Type', 'text/html');
        response.end(html);
        return;
      }
      if (path === '/controller.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(script.text);
        return;
      }
      // The first Designer cannot load its stylesheet, so it fails to initialize and offers Retry.
      if (path === '/insignia-designer.css' && ++stylesheetReads === 1) {
        response.statusCode = 503;
        response.end();
        return;
      }
      if (!/^\/insignia-[A-Za-z0-9_.-]+\.(?:js|css)$/.test(path)) {
        response.statusCode = 404;
        response.end();
        return;
      }
      response.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript');
      response.end(await readFile(new URL(`../dist${path}`, import.meta.url)));
    })().catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const page = await browser.newPage();
  await page.route('**/cart.js', (route) => route.fulfill({ json: { currency: 'USD', attributes: {}, items: [] } }));
  await page.route('**/apps/insignia/v1/**', (route) =>
    new URL(route.request().url()).pathname.endsWith('/sessions')
      ? route.fulfill({
          json: {
            capability: 'abc.def',
            sessionId: '11111111-1111-4111-8111-111111111111',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        })
      : route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }),
  );
  await page.goto(`http://127.0.0.1:${serverPort(server)}/`);
  const english = createCustomerTranslator('en').t;
  const german = createCustomerTranslator('de').t;
  await page
    .locator('dialog')
    .getByRole('button', { name: english('customer:startup.retry'), exact: true })
    .waitFor({ timeout: 30_000 });
  assert.equal(
    await page.locator('iframe').getAttribute('title'),
    english('customer:chrome.designerTitle', { productName: 'Shirt' }),
  );

  // The buyer chose German in a Designer (the choice is stored); the host has not loaded German itself.
  await page.evaluate(() => localStorage.setItem('insignia.customer.language.v1', 'de'));
  await page
    .locator('dialog')
    .getByRole('button', { name: english('customer:startup.retry'), exact: true })
    .click();
  const title = german('customer:chrome.designerTitle', { productName: 'Shirt' });
  await page.locator(`iframe[title="${title}"]`).waitFor({ timeout: 30_000 });
  await page.frameLocator('iframe').locator('.app[lang="de"]').waitFor({ timeout: 30_000 });
  assert.equal(
    await page.evaluate(() => document.querySelector('iframe')?.contentDocument?.documentElement.lang),
    'de',
  );
  assert.equal(await page.evaluate(() => document.querySelector('iframe')?.contentDocument?.title), title);
  assert.equal(stylesheetReads, 2);
});
