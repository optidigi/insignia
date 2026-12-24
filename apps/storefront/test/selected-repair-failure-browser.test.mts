import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop } from './designer-support.mts';

/**
 * #371: a failed repair action crosses the real frame bridge as one validated failure and gets its own copy. Retry
 * takes the confirmation's place only where repeating it can help: a held cart lock.
 */
test('repair-view failures name a held cart lock, offering Retry only for it', async (t) => {
  // `failures` lists, per action, the errors its next calls throw; an exhausted list succeeds.
  const html = (locale: string) => `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.calls=[];window.failures={};
 window.repairFrame=createDesignerFrame({title:'Shirt',locale:${JSON.stringify(locale)},config:${JSON.stringify(designerProduct)},ports:{artwork:{upload:async()=>{throw Error('unused')}},cart:{commit:async()=>{throw Error('unused')}}},onClose(){},
  async onRepair(action){window.calls.push(action);const next=window.failures[action]?.shift();if(next)throw Object.assign(new Error('Raw server message'),next);
   if(action==='remove-all')return[{label:'Shirt',quantity:1}];}});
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
    await frame.locator('.app').waitFor();
    await page.evaluate((value) => {
      Reflect.set(window, 'failures', value);
      Reflect.get(window, 'repairFrame').repair({ signal: new AbortController().signal });
    }, failures);
    await frame.locator('section .dialog-actions').waitFor();
  };
  const button = (name: string) => frame.getByRole('button', { name, exact: true });

  // Another tab holds the cart lock: the busy copy, and Retry confirms the same reviewed removal again.
  await open({ confirm: [{ code: 'CART_BUSY' }] });
  await button('Review removing all customized items').click();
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
  assert.deepEqual(await calls(), ['remove-all', 'confirm', 'confirm'], 'Retry repeats only the confirmation');
  await alert.waitFor({ state: 'detached' });

  // Any other failure keeps the generic copy; the server's message never reaches the buyer.
  await open({ 'remove-all': [{ status: 400, code: 'SOMETHING_ELSE' }] });
  await button('Review removing all customized items').click();
  await alert.waitFor();
  assert.equal(await alert.innerText(), 'Your cart could not be updated. Your customization is still here. Try again.');

  // Formal German copy.
  await open({ confirm: [{ code: 'CART_BUSY' }] }, 'de');
  await button('Entfernung aller personalisierten Artikel prüfen').click();
  await button('Warenkorbänderung bestätigen').click();
  await alert.waitFor();
  assert.match(await alert.innerText(), /^Ihr Warenkorb wird gerade in einem anderen Tab oder Fenster aktualisiert\./);
  assert.equal(await button('Erneut versuchen').count(), 1);
});
