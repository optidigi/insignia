import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, firefox } from 'playwright';
import { designerProduct, designerScripts, openShop } from './designer-support.mts';

for (const engine of [chromium, firefox])
  test(`${engine.name()}: skip link moves focus to the design controls without navigating the srcdoc frame`, async (t) => {
    const html = `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.designerClosed=0;
 window.liveFrame=createDesignerFrame({config:${JSON.stringify(designerProduct)},locale:'en',ports:{artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{})}},onClose(){window.designerClosed++}});
 </script></body></html>`;
    const { browser, origin } = await openShop(t, engine, html, await designerScripts());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${origin}/products/shirt`);
    const frame = page.frameLocator('dialog > iframe');
    const skip = frame.getByRole('link', { name: 'Skip to customization controls', exact: true });
    const state = () =>
      page.evaluate(() => {
        const document = window.document.querySelector('iframe')?.contentDocument;
        return {
          url: document?.URL ?? null,
          app: Boolean(document?.querySelector('.app')),
          focused: document?.activeElement?.id ?? null,
        };
      });

    for (const activate of ['keyboard', 'mouse'] as const) {
      // Each opening moves focus to the app. Wait for it, so it cannot take focus back from the skip link.
      await frame.locator('.app:focus').waitFor({ timeout: 10000 });
      await skip.focus();
      if (activate === 'keyboard') await page.keyboard.press('Enter');
      else await skip.click();
      await page
        .waitForFunction(
          () => window.document.querySelector('iframe')?.contentDocument?.activeElement?.id === 'design-controls',
          undefined,
          { timeout: 2000 },
        )
        .catch(() => undefined);
      assert.deepEqual(await state(), { url: 'about:srcdoc', app: true, focused: 'design-controls' }, activate);
      // The document is still the live Designer: its close control works.
      await frame.getByRole('button', { name: 'Close customizer', exact: true }).click();
      await page.waitForFunction(() => Reflect.get(window, 'designerClosed') === 1);
      await page.evaluate(() => {
        Reflect.set(window, 'designerClosed', 0);
        Reflect.get(window, 'liveFrame').open();
      });
    }
  });
