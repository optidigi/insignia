import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, firefox } from 'playwright';
import { designerProduct, openShop, placedLogo } from './designer-support.mts';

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
 const liveFrame=createDesignerFrame({config:${JSON.stringify(designerProduct)},wording:${JSON.stringify(wording)},locale:'de',...${JSON.stringify(placedLogo)},ports:{artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{})}},onClose(){}});
 opener.onclick=()=>liveFrame.open();
 </script></body></html>`;
    // Cart repair without a current product configuration renders no Designer.
    const repairHtml = `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 ${imports}
 createDesignerFrame({locale:'de',repair:{cause:'unavailable',canRemoveAll:false},onRepair:async()=>undefined,onClose(){}});
 </script></body></html>`;
    const { browser, origin } = await openShop(t, engine, (url) =>
      url.pathname === '/products/repair' ? repairHtml : html,
    );
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const localeRequests: string[] = [];
    page.on('request', (request) => {
      const language = /^\/insignia-customer-([a-z]{2})-.*\.js$/.exec(new URL(request.url()).pathname)?.[1];
      if (language) localeRequests.push(language);
    });
    // The waits below target the rendered Designer; `load` would also wait for every subresource of
    // the srcdoc frame, which timed out in Firefox CI (#921).
    await page.goto(`${origin}/products/shirt`, { waitUntil: 'domcontentloaded' });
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
    await page.goto(`${origin}/products/repair`, { waitUntil: 'domcontentloaded' });
    await frame.getByRole('heading', { name: 'Nicht verfügbar', exact: true }).waitFor();
    assert.equal(await documentLanguage(), 'de', 'repair-only frame language');
    assert.equal(await documentTitle(), 'Personalisierung', 'a frame without a product has a localized generic title');
    assert.equal(await iframe.getAttribute('title'), 'Personalisierung');
  });
