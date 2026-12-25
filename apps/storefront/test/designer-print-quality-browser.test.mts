import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type FrameLocator, firefox } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

const label = 'Low resolution';
const note = (edge: number) =>
  `This image may look blurry when printed. For a sharp print, use at least ${edge} × ${edge} pixels.`;
const shownNote = (edge: number) => `${label}\n${note(edge)}`;
const said = (edge: number) => `${label}. Chest: ${note(edge)}`;
// A 500 pixel square is sharp enough 10 cm wide (127 pixels per inch) and not 20 cm wide (64).
const product = {
  ...designerProduct,
  positions: [
    {
      ...designerProduct.positions[0],
      movementArea: { x: 50, y: 50, width: 60, height: 60 },
      dimensions: [10, 20],
      methodSizePrices: { print: [0, 0] },
      printAreasMm: [
        { width: 100, height: 100 },
        { width: 200, height: 200 },
      ],
    },
  ],
};
const design = {
  ...placedLogo,
  initialArtworks: [
    { ...placedLogo.initialArtworks[0], pixels: { width: 500, height: 500 } },
    { ...placedLogo.initialArtworks[0], id: 'small', name: 'Small.png', pixels: { width: 60, height: 60 } },
  ],
};

const heard = (ui: FrameLocator) =>
  ui.locator('body').evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50)));
    return (Reflect.get(window, 'spoken') as string[]).splice(0);
  });

for (const engine of [chromium, firefox])
  test(`${engine.name()}: a too small image is noted at its placement and once at Review, and said once`, async (t) => {
    const options = JSON.stringify({ config: product, locale: 'en', ...design });
    const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 const review={prepare:async(request)=>{
  const total={quantity:1,totalMinor:'1000',baseTotalMinor:'1000'};
  live.review({currency:'USD',exponent:2,totalMinor:'1000',customizedQuantity:1,currentGroupId:'g',groups:[{id:'g',label:'Shirt',...total}]},request);
  return{expiresAt:new Date(Date.now()+3600000).toISOString()}}};
 const live=createDesignerFrame({...${options},ports:{artwork:{renew:async(artwork)=>artwork},review,cart:{}},onClose(){}});
 </script></body></html>`;
    const { browser, origin } = await openShop(t, engine, html, await designerScripts());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(30_000);
    await page.goto(origin);
    const ui = page.frameLocator('dialog > iframe');
    await ui.locator('.app').waitFor({ timeout: 10000 });
    await ui.locator('body').evaluate((body) => {
      const spoken: string[] = [];
      Reflect.set(window, 'spoken', spoken);
      new MutationObserver((records) => {
        for (const { target } of records) {
          const region = (target instanceof Element ? target : target.parentElement)?.closest('[aria-live="polite"]');
          if (region?.textContent?.includes('blurry')) spoken.push(region.textContent.trim());
        }
      }).observe(body, { childList: true, characterData: true, subtree: true });
    });
    const shown = ui.locator('.print-quality-note');
    const heading = ui.locator('.print-card-heading');
    // A placement that costs nothing says so instead of "+$0.00".
    assert.match(await heading.innerText(), /Included/);
    if ((await heading.getAttribute('aria-expanded')) !== 'true') await heading.click();
    assert.equal(await shown.count(), 0, 'sharp enough at the small size');

    await ui.getByRole('button', { name: /20 cm/ }).click();
    assert.equal((await shown.innerText()).replace(/\n+/g, '\n'), shownNote(788));
    assert.deepEqual(await heard(ui), [said(788)]);
    const box = await shown.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, 'the note fits a phone');

    await ui.getByText('Adjust position', { exact: true }).click();
    await ui.locator('.inline-artwork').focus();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    assert.deepEqual(await heard(ui), [], 'moving the image does not repeat it');

    // Another image that is too small too reads the same, and is said again.
    await ui.locator('.artwork-choice').click();
    await ui.getByRole('button', { name: 'Small.png', exact: true }).click();
    assert.deepEqual(await heard(ui), [said(788)]);
    await ui.getByRole('button', { name: /10 cm/ }).click();
    await ui.getByRole('button', { name: /20 cm/ }).click();
    // Another size needs other pixels.
    assert.deepEqual(await heard(ui), [said(394), said(788)]);
    await ui.getByRole('button', { name: /10 cm/ }).click();
    assert.equal((await shown.innerText()).replace(/\n+/g, '\n'), shownNote(394));

    await ui.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    await ui.getByRole('textbox', { name: 'White Small quantity' }).fill('1');
    await ui.locator('.panel-footer .primary-button').click();
    await ui.getByRole('region', { name: 'Review', exact: true }).waitFor();
    assert.deepEqual(
      (await shown.allInnerTexts()).map((text) => text.replace(/\n+/g, '\n')),
      [`${label}\nChest: ${note(394)}`],
    );
  });
