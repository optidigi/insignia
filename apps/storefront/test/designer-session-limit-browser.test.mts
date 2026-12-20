import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

/**
 * #348: when the per-visitor session limit rejects the session an upload needs, neither "Try again"
 * nor "Choose another file" can succeed. The Designer names the limit and the wait, and offers Close.
 */
test('the per-visitor session limit shows its own copy and wait, with Close instead of retry actions', async (t) => {
  const html = (locale: string) => `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.designerClosed=0;window.retryAfter=1500;
 createDesignerFrame({config:${JSON.stringify(designerProduct)},locale:'${locale}',...${JSON.stringify(placedLogo)},ports:{artwork:{upload:async(file,request)=>{request.onProgress?.('uploading');throw Object.assign(new Error('Customization request could not be completed.'),{status:429,code:'SESSION_RATE_LIMITED',retryAfter:window.retryAfter})}},cart:{commit:()=>new Promise(()=>{})}},onClose(){window.designerClosed++}});
 </script></body></html>`;
  const { browser, origin } = await openShop(
    t,
    chromium,
    (url) => html(url.searchParams.get('locale') ?? 'en'),
    await designerScripts(),
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const frame = page.frameLocator('dialog > iframe');
  const failUpload = async (locale: string, retryAfter: number) => {
    await page.goto(`${origin}/products/shirt?locale=${locale}`);
    await frame.locator('.app').waitFor({ timeout: 10000 });
    await page.evaluate((value) => Reflect.set(window, 'retryAfter', value), retryAfter);
    await frame.locator('#artwork-chest').click();
    await frame
      .locator('input[type=file]')
      .setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from('fixture') });
    const alert = frame.locator('#artwork-upload-error');
    await alert.waitFor();
    return {
      message: await alert.innerText(),
      actions: await frame.locator('.upload-failure-actions button').allInnerTexts(),
    };
  };

  assert.deepEqual(await failUpload('en', 1500), {
    message: 'Too many new customization sessions from your network. Try again in 25 minutes.',
    actions: ['Close'],
  });
  // Close dismisses only the artwork dialog; the Designer and its design stay open.
  await frame.locator('.upload-failure-actions').getByRole('button', { name: 'Close', exact: true }).click();
  await frame.locator('.artwork-dialog').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => Reflect.get(window, 'designerClosed')), 0);
  assert.match(await frame.locator('.app').innerText(), /Logo.png/);

  // Whole minutes, rounded up, with the language's plural form.
  assert.deepEqual(await failUpload('en', 30), {
    message: 'Too many new customization sessions from your network. Try again in 1 minute.',
    actions: ['Close'],
  });
  assert.deepEqual(await failUpload('de', 1500), {
    message: 'Zu viele neue Personalisierungssitzungen aus Ihrem Netzwerk. Versuchen Sie es in 25 Minuten erneut.',
    actions: ['Schließen'],
  });
});
