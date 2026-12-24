import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { bundleDesignerModule, designerProduct, openShop } from './designer-support.mts';

/** After an unknown cart write only a confirmed removal frees the tab; a changed product has no such view (#1301). */
test('repair keeps the cart unchanged until the removal is confirmed; Escape does what Close does', async (t) => {
  const host = await bundleDesignerModule('frame-host.ts');
  const html = `<!doctype html><button id="trigger">Customize</button><script type="module">import{createDesignerFrame}from'/host.js';
window.calls=[];window.closedCount=0;document.querySelector('#trigger').focus();
window.repairFrame=createDesignerFrame({config:${JSON.stringify(designerProduct)},locale:'en',ports:{artwork:{upload:async()=>{throw Error('unused')}},cart:{commit:async()=>{throw Error('must not commit designer')}}},
onClose(){window.closedCount++},
async onRepair(action){window.calls.push(action);if(action==='confirm')return new Promise((resolve)=>{window.releaseConfirm=()=>resolve(undefined)});if(action==='remove-all')return[{label:'Retained sibling',quantity:2}];}});</script>`;
  const { browser, origin } = await openShop(t, chromium, html, { '/host.js': host });
  const page = await browser.newPage();
  await page.goto(origin);
  const frame = page.frameLocator('iframe');
  await frame.locator('.app').waitFor();
  await page.evaluate(() => Reflect.get(window, 'repairFrame').repair({ signal: new AbortController().signal }));
  const view = frame.getByRole('region', { name: 'Your customization needs review', exact: true });
  const button = (name: string) => frame.getByRole('button', { name, exact: true });
  const calls = () => page.evaluate(() => Reflect.get(window, 'calls') as string[]);
  const closed = () => page.evaluate(() => Reflect.get(window, 'closedCount') as number);
  await view.waitFor();
  const bounds = await view.boundingBox();
  assert.ok(bounds && bounds.width <= 600 && bounds.x > 100, 'a centered panel inside the modal');
  assert.deepEqual(await view.getByRole('button').allInnerTexts(), [
    'Review removing all customized items',
    'Retry',
    'Close',
  ]);

  await button('Review removing all customized items').click();
  await frame.getByText('Retained sibling', { exact: false }).waitFor();
  await button('Confirm cart update').focus();
  await page.keyboard.press('Escape');
  await button('Review removing all customized items').waitFor();
  assert.equal(await button('Confirm cart update').count(), 0, 'Escape closes the open removal confirmation first');
  assert.equal(await closed(), 0, 'the view stays open');
  await button('Review removing all customized items').click();
  await button('Cancel').click();
  assert.deepEqual(await calls(), ['remove-all', 'remove-all'], 'nothing is removed yet');

  // Pending action: Close is disabled, so Escape does nothing.
  await button('Review removing all customized items').click();
  await button('Confirm cart update').click();
  await page.waitForFunction(() => typeof Reflect.get(window, 'releaseConfirm') === 'function');
  assert.equal((await calls()).filter((call) => call === 'confirm').length, 1);
  assert.equal(await button('Close').isDisabled(), true);
  await page.keyboard.press('Escape');
  assert.equal(await closed(), 0, 'Escape is inert while busy');
  assert.equal(await button('Confirm cart update').count(), 1, 'the pending confirmation stays');
  await page.evaluate(() => Reflect.get(window, 'releaseConfirm')());
  await button('Close').and(frame.locator(':enabled')).waitFor();
  await button('Cancel').click();
  await button('Review removing all customized items').focus();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => Reflect.get(window, 'closedCount') === 1);
  await page.waitForFunction(() => !document.querySelector('dialog')?.open);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'trigger', 'focus returns to the trigger');
});
