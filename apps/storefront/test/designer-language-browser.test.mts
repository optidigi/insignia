import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium, firefox } from 'playwright';
import { serverPort } from './support.mts';

const config = {
  id: 'language-product',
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

const wording = {
  wordingVersion: '1',
  overlays: {
    it: {
      locale: 'it',
      messages: { 'customer:chrome.designerTitle': { message: 'Personalizza il modello {{productName}}' } },
    },
  },
};

for (const engine of [chromium, firefox])
  test(`${engine.name()}: the iframe and its document follow the Designer language`, async (t) => {
    const dist = new URL('../dist/', import.meta.url);
    const files = await readdir(dist);
    const host = files.find((file) => /^insignia-frame-host-.*\.js$/.test(file));
    const modal = files.find((file) => /^insignia-modal-.*\.js$/.test(file));
    assert(host && modal, 'build the storefront before running its browser tests');
    const imports = `import {createDesignerFrame} from '/${host}';
 import {prepareDesignerLanguage} from '/${modal}';
 await prepareDesignerLanguage('de');`;
    const html = `<!doctype html><html lang="en"><title>Shopify product page</title><body><button id="open">Customize</button><script type="module">
 ${imports}
 const opener=document.querySelector('#open');
 opener.focus();
 const liveFrame=createDesignerFrame({config:${JSON.stringify(config)},wording:${JSON.stringify(wording)},locale:'de',initialPrints:[{id:'chest',method:'print',size:0,artworkId:'asset'}],initialArtworks:[{id:'asset',name:'Logo.png',url:'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/%3E',width:100,height:100}],ports:{artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{})}},onClose(){}});
 opener.onclick=()=>liveFrame.open();
 </script></body></html>`;
    // Cart repair without a current product configuration renders no Designer.
    const repairHtml = `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 ${imports}
 createDesignerFrame({locale:'de',repair:{cause:'unavailable',canRemoveAll:false},onRepair:async()=>undefined,onClose(){}});
 </script></body></html>`;
    const server = createServer((request, response) => {
      void (async () => {
        const path = new URL(request.url ?? '/', 'http://fixture.test').pathname;
        if (path === '/' || path === '/products/shirt' || path === '/products/repair') {
          response.setHeader('Content-Type', 'text/html');
          response.end(path === '/products/repair' ? repairHtml : html);
        } else if (files.includes(path.slice(1))) {
          response.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript');
          response.end(await readFile(new URL(path.slice(1), dist)));
        } else {
          response.statusCode = 404;
          response.end();
        }
      })().catch(() => {
        response.statusCode = 500;
        response.end();
      });
    });
    const browser = await engine.launch({ headless: true });
    t.after(async () => {
      try {
        await browser.close();
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const localeRequests: string[] = [];
    page.on('request', (request) => {
      const language = /^\/insignia-customer-([a-z]{2})-.*\.js$/.exec(new URL(request.url()).pathname)?.[1];
      if (language) localeRequests.push(language);
    });
    // The waits below target the rendered Designer; `load` would also wait for every subresource of
    // the srcdoc frame, which timed out in Firefox CI (#921).
    await page.goto(`http://127.0.0.1:${serverPort(server)}/products/shirt`, { waitUntil: 'domcontentloaded' });
    const iframe = page.locator('dialog > iframe');
    const frame = iframe.contentFrame();
    const documentLanguage = () =>
      page.evaluate(() => document.querySelector('iframe')?.contentDocument?.documentElement.lang);
    // axe's document-title rule runs inside the frame: its own document needs a translated <title>.
    const documentTitle = () => page.evaluate(() => document.querySelector('iframe')?.contentDocument?.title);
    const expectTitle = async (language: string, title: string) => {
      await frame.locator(`.app[lang="${language}"]`).waitFor();
      // When a cached language activates, the matching merchant wording can arrive on the next render.
      await page.waitForFunction(
        (expected) => document.querySelector('iframe')?.contentDocument?.title === expected,
        title,
      );
      assert.equal(await documentLanguage(), language);
      assert.equal(
        await iframe.getAttribute('title'),
        title,
        'the iframe has the same translated name as its document',
      );
      assert.equal(await frame.locator('.header-product h1').innerText(), 'Shirt');
      assert.equal(await page.locator('body > dialog').getAttribute('aria-label'), 'Shirt');
    };
    await expectTitle('de', 'Shirt personalisieren');
    assert.deepEqual([...new Set(localeRequests)], ['de']);
    const openingRequests = localeRequests.length;
    const frameName = await iframe.getAttribute('name');

    const closeDialog = async () => {
      await frame.locator('.header-actions > button.icon-button').click();
      const dialog = frame.locator('dialog.close-dialog');
      await dialog.waitFor();
      const text = {
        title: await dialog.locator('h2').innerText(),
        help: await dialog.locator('#close-dialog-help').innerText(),
      };
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      return text;
    };
    await frame.locator('#customer-language').selectOption('it');
    await expectTitle('it', 'Personalizza il modello Shirt');
    const italian = await closeDialog();
    // The help names the same thing as its title, not the artwork ("Grafica") step.
    assert.match(italian.title, /personalizzazione/);
    assert.match(italian.help, /personalizzazione/);
    assert.doesNotMatch(italian.help, /design/);

    await frame.locator('#customer-language').selectOption('es');
    await expectTitle('es', 'Personalizar Shirt');
    const spanish = await closeDialog();
    assert.equal(spanish.title, '¿Cerrar la personalización?');
    // "diseño" is the artwork in Spanish; the help names the whole customization like its title.
    assert.match(spanish.help, /personalización/);
    assert.doesNotMatch(spanish.help, /diseño/);

    await frame.locator('#customer-language').selectOption('');
    await expectTitle('de', 'Shirt personalisieren');
    await frame.locator('#customer-language').selectOption('it');
    await expectTitle('it', 'Personalizza il modello Shirt');

    await frame.locator('.header-actions > button.icon-button').click();
    await frame.getByRole('button', { name: 'Chiudi personalizzazione', exact: true }).click();
    await page.locator('body > dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'open');
    await page.locator('#open').click();
    await expectTitle('it', 'Personalizza il modello Shirt');
    assert.equal(await iframe.getAttribute('name'), frameName, 'reopening reuses the same iframe');
    await frame.locator('#customer-language').selectOption('');
    await expectTitle('de', 'Shirt personalisieren');
    assert.deepEqual(localeRequests.slice(openingRequests), ['it', 'es'], 'each selected locale is fetched once');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.title(), 'Shopify product page');

    // A repair-only frame has no Designer to mirror its language; the srcdoc carries a baseline.
    await page.goto(`http://127.0.0.1:${serverPort(server)}/products/repair`, { waitUntil: 'domcontentloaded' });
    await frame.getByRole('heading', { name: 'Nicht verfügbar', exact: true }).waitFor();
    assert.equal(await documentLanguage(), 'de', 'repair-only frame language');
    assert.equal(await documentTitle(), 'Personalisierung', 'a frame without a product has a localized generic title');
    assert.equal(await iframe.getAttribute('title'), 'Personalisierung');
  });
