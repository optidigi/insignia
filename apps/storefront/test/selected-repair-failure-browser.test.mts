import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerScripts, openShop } from './designer-support.mts';

/**
 * #371: a failed repair action crosses the real frame bridge as one validated failure and gets its own copy. Retry
 * is offered only where repeating the action can help: a held cart lock, not a cart over its limit.
 */
test('repair-view failures name the cart limit and a held cart lock, offering Retry only for the lock', async (t) => {
  // `failures` lists, per action, the errors its next calls throw; an exhausted list succeeds.
  const html = (locale: string) => `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.calls=[];window.failures={};
 createDesignerFrame({title:'Shirt',locale:${JSON.stringify(locale)},repair:{cause:'review-required',canStart:false,canRemoveGroup:true,canRemoveAll:true},onClose(){},
  async onRepair(action){window.calls.push(action);const next=window.failures[action]?.shift();if(next)throw Object.assign(new Error('Raw server message'),next);
   if(action==='confirm')return;return{currency:'USD',exponent:2,totalMinor:action==='remove-all'?'0':'1500',customizedQuantity:1,groups:[]};}});
 </script></body></html>`;
  const { browser, origin } = await openShop(
    t,
    chromium,
    (url) => html(url.searchParams.get('locale') ?? 'en'),
    await designerScripts(),
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const frame = page.frameLocator('iframe');
  const alert = frame.getByRole('alert');
  const calls = () => page.evaluate(() => Reflect.get(window, 'calls') as string[]);
  const open = async (failures: Record<string, object[]>, locale = 'en') => {
    await page.goto(`${origin}/products/shirt?locale=${locale}`);
    await page.evaluate((value) => Reflect.set(window, 'failures', value), failures);
    await frame.locator('section .dialog-actions').waitFor();
  };
  const button = (name: string) => frame.getByRole('button', { name, exact: true });

  // Native cart edits pushed the cart over its signed-set limit: the cart-limit copy, and no Retry.
  await open({ 'remove-group': [{ status: 422, code: 'CAPACITY_EXCEEDED' }] });
  await button('Review removing this customization').click();
  await alert.waitFor();
  assert.equal(
    await alert.innerText(),
    'Your cart has reached the customization limit of 32 customized cart lines and 10,000 customized items. Remove items from your cart or lower quantities to continue.',
  );
  assert.equal(await button('Retry').count(), 1, 'only the review’s own Retry (reopen the Designer) is offered');
  // Remove all still works.
  await button('Review removing all customized items').click();
  await button('Confirm cart update').click();
  await page.waitForFunction(() => (Reflect.get(window, 'calls') as string[]).includes('confirm'));

  // Over 200 cart lines in total.
  await open({ 'remove-group': [{ status: 422, code: 'CAPACITY_EXCEEDED', reason: 'CART_LINES' }] });
  await button('Review removing this customization').click();
  await alert.waitFor();
  assert.equal(
    await alert.innerText(),
    'Your cart has too many items to add this customization. Remove items from your cart to continue.',
  );

  // A design that stays is of a product this company can't have customized.
  await open({ 'remove-group': [{ code: 'COMPANY_BUYER', item: 'Cap' }] });
  await button('Review removing this customization').click();
  await alert.waitFor();
  assert.equal(
    await alert.innerText(),
    "Your cart has a product that can't be customized for your company: Cap. Remove it to continue.",
  );

  // Another tab holds the cart lock: the busy copy, and Retry confirms the same reviewed removal again.
  await open({ confirm: [{ code: 'CART_BUSY' }] });
  await button('Review removing this customization').click();
  await button('Confirm cart update').click();
  await alert.waitFor();
  assert.equal(
    await alert.innerText(),
    'Your cart is being updated in another tab or window. Wait until it finishes, then try again.',
  );
  assert.equal(await button('Confirm cart update').count(), 0, 'Retry takes the confirmation’s place');
  await button('Retry').click();
  await page.waitForFunction(
    () => (Reflect.get(window, 'calls') as string[]).filter((c) => c === 'confirm').length === 2,
  );
  assert.deepEqual(await calls(), ['remove-group', 'confirm', 'confirm'], 'Retry repeats only the confirmation');
  await alert.waitFor({ state: 'detached' });

  // Any other failure keeps the generic copy; the server's message never reaches the buyer.
  await open({ 'remove-group': [{ status: 400, code: 'SOMETHING_ELSE' }] });
  await button('Review removing this customization').click();
  await alert.waitFor();
  assert.equal(await alert.innerText(), 'Your cart could not be updated. Your customization is still here. Try again.');

  // Formal German copy.
  await open({ confirm: [{ code: 'CART_BUSY' }] }, 'de');
  await button('Entfernung dieser Personalisierung prüfen').click();
  await button('Warenkorbänderung bestätigen').click();
  await alert.waitFor();
  assert.match(await alert.innerText(), /^Ihr Warenkorb wird gerade in einem anderen Tab oder Fenster aktualisiert\./);
  assert.equal(await button('Erneut versuchen').count(), 1);
});
