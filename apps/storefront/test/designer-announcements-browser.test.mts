import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { type BrowserType, chromium, type FrameLocator, firefox, type Page } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

const position = designerProduct.positions[0];
const product = {
  ...designerProduct,
  maxQuantity: 3,
  sizes: [...designerProduct.sizes, { id: 'large', label: 'Large' }],
  colors: [{ ...designerProduct.colors[0], availableSizeIds: ['small', 'large'] }],
  variantMatrix: [
    ...designerProduct.variantMatrix,
    { rowId: 'white', columnId: 'large', variantId: '102', available: true },
  ],
  positions: [
    {
      ...position,
      movementArea: { x: 50, y: 50, width: 60, height: 60 },
      dimensions: [10, 12],
      methodSizePrices: { print: [0, 0] },
    },
  ],
};

/** The Designer with a synthetic shop whose upload and cart answers the test releases. */
async function openDesigner(t: TestContext, engine: BrowserType, { artwork = true } = {}) {
  const options = JSON.stringify({ config: product, locale: 'en', ...(artwork ? placedLogo : {}) });
  const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 const later=()=>new Promise((resolve,reject)=>{window.answer={resolve,reject}});
 const review={prepare:async(request)=>{
  await window.reviewHeld;
  const total={quantity:1,totalMinor:'1000',baseTotalMinor:'1000'};
  live.review({currency:'USD',exponent:2,totalMinor:'1000',customizedQuantity:1,currentGroupId:'g',groups:[{id:'g',label:'Shirt',...total}]},request);
  return{expiresAt:new Date(Date.now()+3600000).toISOString()}}};
 const ports={artwork:{upload:(file,{onProgress})=>{window.progress=onProgress;return later()}},review,cart:{commit:later}};
 const live=createDesignerFrame({...${options},ports,onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, engine, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(30_000);
  await page.goto(origin);
  const ui = page.frameLocator('dialog > iframe');
  await ui.locator('.app').waitFor({ timeout: 10000 });
  // What a screen reader is told: text that changes inside a polite, atomic region that was already there. Orca 50.3
  // speaks these and ignores the same change in a region with role="status".
  await ui.locator('body').evaluate((body) => {
    const spoken: string[] = [];
    Reflect.set(window, 'spoken', spoken);
    const texts = new WeakMap<Element, string | null>();
    new MutationObserver((records) => {
      const regions = new Set(
        records.map(({ target }) =>
          (target instanceof Element ? target : target.parentElement)?.closest(
            '[aria-live="polite"][aria-atomic="true"]:not([role]):not(button *)',
          ),
        ),
      );
      for (const region of regions) {
        // Chromium does not report a change that leaves the same text.
        if (!region || texts.get(region) === region.textContent) continue;
        texts.set(region, region.textContent);
        if (region.textContent) spoken.push(region.textContent.trim());
      }
    }).observe(body, { childList: true, characterData: true, subtree: true });
  });
  return { page, ui };
}
/** The messages spoken since the last call. */
const heard = (ui: FrameLocator) =>
  ui.locator('body').evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50)));
    return (Reflect.get(window, 'spoken') as string[]).splice(0);
  });
const focused = (ui: FrameLocator, locator: ReturnType<FrameLocator['locator']>, message: string) =>
  assert.doesNotReject(locator.and(ui.locator(':focus')).waitFor({ timeout: 2000 }), message);
const press = async (page: Page, locator: ReturnType<FrameLocator['locator']>) => {
  await locator.focus();
  await page.keyboard.press('Enter');
};

for (const engine of [chromium, firefox]) {
  test(`${engine.name()}: moving a step forward or back focuses the new step under its own name`, async (t) => {
    const { page, ui } = await openDesigner(t, engine);
    const step = (name: string) => ui.getByRole('region', { name, exact: true });
    await press(page, ui.getByRole('button', { name: 'Choose quantities', exact: true }));
    await focused(ui, step('Quantities'), 'the next step');
    await ui.getByRole('textbox', { name: 'White Small quantity' }).fill('1');
    await press(page, ui.locator('.panel-footer .primary-button'));
    await focused(ui, step('Review'), 'Review');
    await press(page, ui.getByRole('button', { name: 'Previous step' }));
    await focused(ui, step('Quantities'), 'back from Review');
    await press(page, ui.getByRole('button', { name: 'Previous step' }));
    await focused(ui, step('Artwork'), 'back to Artwork, where Previous step no longer exists');
  });

  test(`${engine.name()}: an upload keeps the keyboard in its dialog and says how far it is`, async (t) => {
    const { page, ui } = await openDesigner(t, engine);
    const choose = async (button: string) => {
      const chooser = page.waitForEvent('filechooser');
      await press(page, ui.getByRole('button', { name: button, exact: true }));
      await (await chooser).setFiles({
        name: 'logo.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64',
        ),
      });
    };
    const uploading = ui.getByRole('region', { name: 'logo.png', exact: true });
    await ui.locator('.artwork-choice').click();
    await heard(ui);
    await choose('browse files');
    await focused(ui, uploading, 'the pressed button is gone; the upload itself has focus');
    await page.waitForFunction(() => Reflect.has(window, 'progress'));
    await page.evaluate(() => Reflect.get(window, 'progress')('uploading'));
    await ui.getByText('Uploading artwork…', { exact: true }).waitFor();
    await page.evaluate(() => Reflect.get(window, 'progress')('processing'));
    await ui.getByText('Checking artwork…', { exact: true }).waitFor();
    assert.deepEqual((await heard(ui)).slice(-2), ['Uploading artwork…', 'Checking artwork…']);
    await page.keyboard.press('Enter');
    await focused(ui, uploading, 'a second Enter does not cancel the upload');
    await page.keyboard.press('Tab');
    await focused(ui, ui.getByRole('button', { name: 'Cancel upload', exact: true }), 'Cancel upload is next');
    await page.keyboard.press('Enter');
    await focused(ui, ui.getByRole('button', { name: 'browse files', exact: true }), 'after Cancel upload');
    await choose('browse files');
    await focused(ui, uploading, 'a second upload');
    await page.evaluate(() => Reflect.get(window, 'answer').reject(Object.assign(new Error('x'), { status: 422 })));
    await ui.getByRole('alert').waitFor();
    const wayOn = ui.locator('.upload-failure-actions button').first();
    await focused(ui, wayOn, 'a failed upload offers its way on');
    // Focus speech can cut the alert short, so the button itself says why.
    const cause = await ui.getByRole('alert').innerText();
    await wayOn.and(ui.getByRole('button', { description: cause, exact: true })).waitFor();
  });

  test(`${engine.name()}: a refused Add to cart gives the keyboard back to the button`, async (t) => {
    const { page, ui } = await openDesigner(t, engine);
    await ui.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    // Before the quantity: the Designer prepares the review soon after it changes.
    await page.evaluate(() => {
      Reflect.set(window, 'reviewHeld', new Promise((resolve) => Reflect.set(window, 'releaseReview', resolve)));
    });
    await ui.getByRole('textbox', { name: 'White Small quantity' }).fill('1');
    await ui.locator('.panel-footer .primary-button').click();
    // Review takes the focus one frame after the step changes. Its button is the one that Add to cart becomes, so a
    // press before that frame loses the focus to Review.
    await focused(ui, ui.getByRole('region', { name: 'Review', exact: true }), 'Review');
    // The earliest press there is: at the moment the button can be used.
    await ui.locator('.cart-button').evaluate((button: HTMLButtonElement) => {
      new MutationObserver((_, observer) => {
        if (button.disabled) return;
        observer.disconnect();
        button.focus();
        button.click();
      }).observe(button, { attributes: true });
    });
    await page.evaluate(() => Reflect.get(window, 'releaseReview')());
    await ui.getByRole('button', { name: 'Adding to cart…' }).waitFor();
    await page.waitForFunction(() => Reflect.has(window, 'answer'));
    await page.evaluate(() =>
      Reflect.get(window, 'answer').reject(Object.assign(new Error('x'), { cartRejected: true, stock: true })),
    );
    await ui.getByRole('alert').waitFor();
    await focused(ui, ui.locator('.panel-footer .primary-button'), 'the button that was disabled while adding');
    // Focus speech cuts the alert short, so the button itself says why.
    await ui
      .locator('.panel-footer .primary-button')
      .and(ui.getByRole('button', { description: /enough stock/ }))
      .waitFor();
  });

  test(`${engine.name()}: + and − say the new quantity, and the limit does not drop the keyboard`, async (t) => {
    const { page, ui } = await openDesigner(t, engine);
    await ui.getByRole('button', { name: 'Choose quantities', exact: true }).click();
    const small = (action: string) => ui.getByRole('button', { name: `${action} White Small quantity`, exact: true });
    await heard(ui);
    await press(page, small('Increase'));
    assert.deepEqual(await heard(ui), ['1 item']);
    await page.keyboard.press('Enter');
    assert.deepEqual(await heard(ui), ['2 items']);
    await press(page, small('Decrease'));
    assert.deepEqual(await heard(ui), ['1 item']);
    // The same number for another size is a new result.
    await press(page, ui.getByRole('button', { name: 'Increase White Large quantity', exact: true }));
    assert.deepEqual(await heard(ui), ['1 item']);
    await press(page, small('Decrease'));
    assert.deepEqual(await heard(ui), ['0 items']);
    const quantity = ui.getByRole('textbox', { name: 'White Small quantity' });
    for (const [action, limit] of [
      ['Decrease', '0'],
      ['Increase', String(product.maxQuantity)],
    ] as const) {
      const button = small(action);
      await button.focus();
      for (let press = 0; press < product.maxQuantity + 2; press++) await page.keyboard.press('Enter');
      assert.equal(await quantity.inputValue(), limit, `${action} stops at the limit`);
      await focused(ui, button, `${action} keeps the keyboard at the limit`);
      assert.equal(await button.getAttribute('aria-disabled'), 'true');
      await heard(ui);
    }
    // Typing is echoed by the field itself.
    await quantity.fill('2');
    assert.deepEqual(await heard(ui), []);
  });

  test(`${engine.name()}: each artwork move is said, also when it repeats the last one`, async (t) => {
    const { page, ui } = await openDesigner(t, engine);
    await ui.getByText('Adjust position', { exact: true }).click();
    const left = ui.getByRole('button', { name: 'Move artwork left', exact: true });
    await heard(ui);
    await press(page, left);
    assert.deepEqual(await heard(ui), ['Artwork moved left.']);
    await page.keyboard.press('Enter');
    assert.deepEqual(await heard(ui), ['Artwork moved left.']);
    await press(page, ui.getByRole('button', { name: 'Reset position', exact: true }));
    assert.deepEqual(await heard(ui), ['Position reset to the default.']);
    const artwork = ui.locator('.inline-artwork');
    await artwork.focus();
    for (let move = 0; move < 2; move++) {
      await page.keyboard.press('ArrowUp');
      assert.deepEqual(await heard(ui), ['Artwork moved up.'], `arrow key press ${move + 1}`);
    }
  });

  test(`${engine.name()}: removing artwork is said once, and the artwork only offers arrow keys that work`, async (t) => {
    const { page, ui } = await openDesigner(t, engine);
    const artwork = ui.locator('.inline-artwork');
    assert.match((await artwork.getAttribute('aria-keyshortcuts')) ?? '', /ArrowUp/);
    await press(page, ui.locator('.print-card-heading'));
    await ui.getByRole('button', { name: 'Select Logo.png artwork for Chest', exact: true }).waitFor();
    assert.equal(await artwork.getAttribute('aria-keyshortcuts'), null);
    assert.equal(await artwork.getAttribute('aria-description'), null);
    await press(page, ui.locator('.print-card-heading'));
    await heard(ui);
    await press(page, ui.getByRole('button', { name: 'Remove artwork', exact: true }));
    assert.deepEqual(await heard(ui), ['Chest: Artwork removed.']);
    await press(page, ui.getByRole('button', { name: 'Undo', exact: true }));
    assert.deepEqual(await heard(ui), ['Artwork restored.']);
  });
}
