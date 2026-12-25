import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

const bounds = [10, 25].map((width) => ({ width, maximumHeight: width }));
const place = (x: number) => ({
  x,
  y: 50,
  width: 10,
  maximumHeight: 10,
  sizeBounds: bounds,
  movementArea: { x, y: 50, width: 30, height: 30 },
});
const [white] = designerProduct.colors;
/** Blue's print area is in the middle; White's is 10% further to the right. */
const product = {
  ...designerProduct,
  colors: [
    { ...white, id: 'blue', name: 'Blue' },
    { ...white, id: 'white', name: 'White' },
  ],
  variantMatrix: [
    { rowId: 'blue', columnId: 'small', variantId: '101', available: true },
    { rowId: 'white', columnId: 'small', variantId: '102', available: true },
  ],
  positions: [
    {
      ...designerProduct.positions[0],
      ...place(50),
      dimensions: [10, 25],
      methodSizePrices: { print: [0, 0] },
      sizeLabels: ['Small', 'Large'],
    },
  ],
  positionOverrides: { blue: { chest: place(50) }, white: { chest: place(60) } },
};

test('the artwork moves only where every chosen colour allows it', async (t) => {
  const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 createDesignerFrame({...${JSON.stringify({ config: product, locale: 'en', ...placedLogo })},ports:{artwork:{renew:async(artwork)=>artwork},cart:{}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(30_000);
  await page.goto(origin);
  const ui = page.frameLocator('dialog > iframe');
  await ui.locator('.app').waitFor({ timeout: 10000 });
  const heading = ui.locator('.print-card-heading');
  if ((await heading.getAttribute('aria-expanded')) !== 'true') await heading.click();
  const artwork = ui.locator('.inline-artwork');
  /** The artwork's centre and the sides of the dashed area, as percentages of the photo. */
  const seen = () =>
    artwork.evaluate((element: HTMLElement) => {
      const photo = element.offsetParent?.getBoundingClientRect();
      if (!photo) throw new Error('No photo');
      const percent = (x: number) => Math.round(((x - photo.left) / photo.width) * 100);
      const box = element.getBoundingClientRect();
      const area = element.ownerDocument.querySelector('.artwork-allowed-area')?.getBoundingClientRect();
      return { center: percent(box.left + box.width / 2), area: area && [percent(area.left), percent(area.right)] };
    });
  const drag = async (distance: number) => {
    const box = await artwork.boundingBox();
    assert.ok(box);
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + distance, y, { steps: 4 });
    await page.mouse.up();
  };
  const next = ui.locator('.primary-button');

  assert.deepEqual(await seen(), { center: 50, area: [35, 65] });
  await drag(-300);
  assert.equal((await seen()).center, 40, 'Blue alone allows this');

  // White is chosen after the artwork was moved.
  await next.click();
  await ui.locator('#quantity-blue-small').fill('1');
  await ui.locator('#quantity-white-small').fill('1');
  await next.click();
  await ui.getByText('The Chest artwork is outside the allowed area on White.').first().click();
  await artwork.and(ui.locator('.is-selected')).waitFor();
  assert.deepEqual(await seen(), { center: 40, area: [45, 65] });
  await drag(300);
  assert.equal((await seen()).center, 60);
  await drag(-300);
  assert.equal((await seen()).center, 50, 'as far left as White allows');
  await artwork.focus();
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal((await seen()).center, 50);

  // White is shown now. Large has no spot in common: each colour keeps its own place, and nothing blocks.
  await ui.getByRole('button', { name: /^Large/ }).click();
  await ui.getByText("can't be moved, because Blue has a different allowed area").waitFor();
  assert.deepEqual(await seen(), { center: 60, area: undefined });
  await next.click();
  await ui.locator('#quantity-blue-small').waitFor();
  await ui.locator('.back-button').click();

  await ui.getByRole('button', { name: /^Small/ }).click();
  await drag(-300);
  assert.equal((await seen()).center, 50);
  await ui.getByText('Adjust position', { exact: true }).click();
  await ui.getByRole('button', { name: 'Reset position' }).click();
  assert.equal((await seen()).center, 60, "White's own centre");
});
