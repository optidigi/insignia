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

test('Quantities says how much of the cart limit is used once it is near, with what the cart already holds', async (t) => {
  const sizes = Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, label: `Size ${index + 1}` }));
  const config = {
    ...designerProduct,
    sizes,
    colors: [{ ...designerProduct.colors[0], availableSizeIds: sizes.map(({ id }) => id) }],
    variantMatrix: sizes.map(({ id }, index) => ({
      rowId: 'white',
      columnId: id,
      variantId: String(101 + index),
      available: true,
    })),
  };
  const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 createDesignerFrame({config:${JSON.stringify(config)},locale:'en',...${JSON.stringify(placedLogo)},ports:{artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{}),otherLines:async()=>26}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  const ui = page.frameLocator('dialog > iframe');
  await ui.locator('.steps button').nth(1).click();
  const limit = ui.locator('.quantity-cart-limit');
  const fill = (index: number) => ui.locator(`#quantity-white-s${index}`).fill('2');
  await fill(0);
  assert.equal(await limit.count(), 0);
  await fill(1);
  await ui
    .locator('.quantity-cart-limit', { hasText: '28 of 32 customized cart lines used. Each option is one line.' })
    .waitFor();
  for (const index of [2, 3, 4, 5, 6]) await fill(index);
  await ui
    .locator('.quantity-cart-limit.exceeded', { hasText: 'Cart limit exceeded: 33 of 32 customized lines.' })
    .waitFor();
  await ui.locator('#quantity-white-s6').fill('0');
  await ui.locator('.quantity-cart-limit:not(.exceeded)', { hasText: /^32 of 32 / }).waitFor();
});
