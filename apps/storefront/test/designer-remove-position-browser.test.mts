import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop } from './designer-support.mts';

test('the first position a shopper picks can be removed before it has artwork', async (t) => {
  const [chest] = designerProduct.positions;
  const config = { ...designerProduct, positions: [chest, { ...chest, id: 'back', name: 'Back' }] };
  const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 createDesignerFrame({config:${JSON.stringify(config)},locale:'en',ports:{artwork:{upload:()=>new Promise(()=>{})},cart:{commit:()=>new Promise(()=>{})}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  const ui = page.frameLocator('dialog > iframe');
  await ui.locator('#add-first-artwork').click();
  await ui.getByRole('dialog').getByRole('button', { name: /Chest/ }).click();
  const close = ui.getByRole('dialog').getByRole('button', { name: 'Close', exact: true });
  if (await close.isVisible()) await close.click();
  await ui.locator('#print-heading-chest').waitFor();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await ui.getByRole('button', { name: 'Remove', exact: true }).click();
  await ui.locator('#add-first-artwork').waitFor();
  assert.equal(await ui.locator('.print-card').count(), 0);
  await ui.getByRole('button', { name: 'Undo', exact: true }).click();
  await ui.locator('#print-heading-chest').waitFor();
});
