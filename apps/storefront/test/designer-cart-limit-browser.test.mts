import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { BUYER_CART_CAPACITY, type BuyerCartCapacity, EARLIER_CART_CAPACITY } from '@insignia/contracts';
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
    full: boolean,
    cartCapacity: BuyerCartCapacity,
  ) => `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.preparations=0;
 const limit=()=>Object.assign(new Error(${server ? "'Your cart has reached the customization limit.'" : "'Cart customization limit reached'"}),${server ? "{status:422,code:'CAPACITY_EXCEEDED'" : "{code:'CAPACITY_EXCEEDED'"}${lines ? ',cartLines:true}' : '}'});
 createDesignerFrame({config:${JSON.stringify({ ...designerProduct, cartCapacity })},locale:'${locale}',...${JSON.stringify(placedLogo)},ports:{artwork:{upload:()=>new Promise(()=>{})},review:{prepare:async()=>{window.preparations++;throw limit()}},cart:{commit:async(request)=>{request.onPreparing?.();throw limit()},otherLines:async()=>${full ? cartCapacity.variants : 0}}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(
    t,
    chromium,
    (url) =>
      html(
        url.searchParams.get('locale') ?? 'en',
        url.searchParams.has('server'),
        url.searchParams.has('lines'),
        url.searchParams.has('full'),
        url.searchParams.has('larger') ? BUYER_CART_CAPACITY : EARLIER_CART_CAPACITY,
      ),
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
    message: 'Maximum reached. Remove some items to order separately.',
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
    message: 'Maximum erreicht. Entfernen Sie einige Artikel und bestellen Sie diese separat.',
    action: 'Mengen bearbeiten',
  });
  assert.deepEqual(await review('locale=en&server&larger'), english);
  // Over 200 cart lines in total: generic copy, since the buyer didn't exceed the customized ones.
  assert.deepEqual(await review('locale=en&server&lines'), {
    message: 'Your cart has too many items to add this customization. Remove items from your cart to continue.',
    action: 'Edit quantities',
  });

  // Quantities already says how many fields to clear: the refusal would say it twice.
  assert.deepEqual(await review('locale=en&server&full'), english);
  await frame.locator('.panel-footer .primary-button').click();
  await frame.locator('.quantity-cart-limit').waitFor();
  assert.equal(await frame.locator('.cart-submit-error').count(), 0);
});

async function quantitiesFollow(t: TestContext, cartCapacity: BuyerCartCapacity) {
  const { variants: lines, quantity: pieces } = cartCapacity;
  const sizes = Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, label: `Size ${index + 1}` }));
  const config = {
    ...designerProduct,
    maxQuantity: pieces,
    cartCapacity,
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
 globalThis.insigniaUsage='/apps/insignia';
 createDesignerFrame({config:${JSON.stringify(config)},locale:'en',...${JSON.stringify(placedLogo)},ports:{artwork:{upload:()=>new Promise(()=>{})},review:{prepare:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{}),otherLines:async()=>${lines - 6}}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  page.setDefaultTimeout(10000);
  const usage: unknown[] = [];
  await page.route('**/v1/usage', async (route) => {
    usage.push(route.request().postDataJSON());
    await route.fulfill({ status: 204 });
  });
  await page.goto(origin);
  const ui = page.frameLocator('dialog > iframe');
  await ui.locator('.steps button').nth(1).click();
  const limit = ui.locator('.quantity-cart-limit');
  const fill = (index: number) => ui.locator(`#quantity-white-s${index}`).fill('2');
  for (const index of [0, 1, 2, 3, 4, 5]) await fill(index);
  assert.equal(await limit.count(), 0, `${lines} of ${lines} fits`);
  await fill(6);
  await limit.getByText('Your cart is full. Clear 1 field and order that separately.', { exact: true }).waitFor();
  await fill(7);
  await limit.getByText(/Clear 2 fields and order those separately\.$/).waitFor();
  await ui.locator('#quantity-white-s6').fill('0');
  await ui.locator('#quantity-white-s7').fill('0');
  await limit.waitFor({ state: 'detached' });
  await fill(6);
  await fill(7);
  await limit.waitFor();
  // Only the code, and once per opening.
  assert.deepEqual(usage, [{ code: 'opened' }, { code: 'error_capacity' }]);
  await ui.locator('#quantity-white-s6').fill('0');
  await ui.locator('#quantity-white-s7').fill('0');

  const field = ui.locator('#quantity-white-s0');
  const error = ui.locator('#quantity-white-s0-error');
  await field.fill(pieces.toLocaleString('en-US'));
  assert.equal(await error.count(), 0);
  await field.blur();
  assert.equal(await field.inputValue(), String(pieces));
  // On a desktop six fields share a row.
  await page.setViewportSize({ width: 800, height: 740 });
  assert.equal(await field.evaluate((input) => input.scrollWidth > input.clientWidth), false, 'every digit is shown');
  // These and 5 times 2, at 10 dollars.
  const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  await ui
    .locator('.panel-footer')
    .getByText(dollars.format((pieces + 10) * 10))
    .first()
    .waitFor();
  await field.fill(String(pieces + 1));
  await error.getByText(`Enter a whole number, up to ${pieces.toLocaleString('en-US')}.`, { exact: true }).waitFor();
}
test('Quantities says how many options to remove once the cart can’t hold them, with what the cart already has', (t) =>
  quantitiesFollow(t, EARLIER_CART_CAPACITY));
test('Quantities takes 64 options of 500,000 pieces when the store’s release does', (t) =>
  quantitiesFollow(t, BUYER_CART_CAPACITY));
