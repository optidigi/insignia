import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

/**
 * #335: the storefront pre-check and the server's 422 both carry `code: 'CAPACITY_EXCEEDED'`. Through the
 * real iframe bridge the Designer names the cart limit and offers Edit quantities, never a futile Retry.
 */
test('a cart over the signed-set capacity crosses the frame bridge as a cart limit with Edit quantities', async (t) => {
  // `server` mimics the buyer API's 422; otherwise the storefront pre-check's error. `lines`: over 200 cart lines.
  const html = (
    locale: string,
    server: boolean,
    lines: boolean,
  ) => `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.preparations=0;
 const limit=()=>Object.assign(new Error(${server ? "'Your cart has reached the customization limit.'" : "'Cart customization limit reached'"}),${server ? "{status:422,code:'CAPACITY_EXCEEDED'" : "{code:'CAPACITY_EXCEEDED'"}${lines ? ',cartLines:true}' : '}'});
 createDesignerFrame({config:${JSON.stringify(designerProduct)},locale:'${locale}',...${JSON.stringify(placedLogo)},ports:{artwork:{upload:()=>new Promise(()=>{})},review:{prepare:async()=>{window.preparations++;throw limit()}},cart:{commit:async(request)=>{request.onPreparing?.();throw limit()}}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(
    t,
    chromium,
    (url) =>
      html(url.searchParams.get('locale') ?? 'en', url.searchParams.has('server'), url.searchParams.has('lines')),
    await designerScripts(),
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const frame = page.frameLocator('dialog > iframe');
  const review = async (query: string) => {
    await page.goto(`${origin}/products/shirt?${query}`);
    await frame.locator('.app').waitFor({ timeout: 10000 });
    await frame.locator('.steps button').nth(1).click();
    await frame.locator('#quantity-white-small').fill('2');
    await frame.locator('.steps button').nth(2).click();
    const alert = frame.locator('.cart-submit-error');
    await alert.waitFor();
    return {
      message: await alert.innerText(),
      action: await frame.locator('.panel-footer .primary-button').innerText(),
    };
  };
  const english = {
    message:
      'Cart limit exceeded: up to 32 customized lines and 10,000 customized items. Each option is one line. Choose fewer options or items, or remove some from your cart.',
    action: 'Edit quantities',
  };

  for (const query of ['locale=en', 'locale=en&server']) {
    assert.deepEqual(await review(query), english, query);
    const preparations = await page.evaluate(() => Reflect.get(window, 'preparations'));
    // The primary action goes back to Quantities; it never re-sends the same rejected cart.
    await frame.locator('.panel-footer .primary-button').click();
    await frame.locator('.app[data-step="1"]').waitFor();
    assert.equal(await page.evaluate(() => Reflect.get(window, 'preparations')), preparations);
  }
  assert.deepEqual(await review('locale=de&server'), {
    message:
      'Warenkorblimit überschritten: höchstens 32 personalisierte Positionen und 10.000 personalisierte Artikel. Jede Option ist eine Position. Wählen Sie weniger Optionen oder Artikel oder entfernen Sie einige aus dem Warenkorb.',
    action: 'Mengen bearbeiten',
  });
  // Over 200 cart lines in total: generic copy, since 32 / 10,000 is not what the buyer exceeded.
  assert.deepEqual(await review('locale=en&server&lines'), {
    message: 'Your cart has too many items to add this customization. Remove items from your cart to continue.',
    action: 'Edit quantities',
  });
});
