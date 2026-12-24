import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

/** One option, so the Designer has one row that carries the option's name. */
const colours = ['Black', 'Navy', 'Red', 'Sand', 'White'];
const [row] = designerProduct.colors;
const config = {
  ...designerProduct,
  maxQuantity: 10_000,
  sizes: colours.map((label) => ({ id: label.toLowerCase(), label })),
  colors: [
    {
      ...row,
      name: 'Selection',
      nameSource: 'generic-selection',
      availableSizeIds: colours.map((c) => c.toLowerCase()),
    },
  ],
  variantMatrix: colours.map((label, at) => ({
    rowId: 'white',
    columnId: label.toLowerCase(),
    variantId: `${101 + at}`,
    available: true,
  })),
  optionPresentation: {
    rowOption: { label: 'Selection', labelSource: 'generic-selection', display: 'named-choice' },
    columnOption: { label: 'Color' },
  },
};
const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 const refuse=async()=>{throw Object.assign(new Error('refused'),{code:'CART_REJECTED',stock:true})};
 const prepare=async(request)=>{
  const quantity=Object.values(request.design.quantities).reduce((sum,value)=>sum+(value??0),0),total=String(1000*quantity);
  frame.review({currency:'USD',exponent:2,customizedQuantity:quantity,totalMinor:total,groups:[{id:'g',quantity,totalMinor:total,baseTotalMinor:total}]},request);
 };
 const frame=createDesignerFrame({...JSON.parse(decodeURIComponent(location.hash.slice(1))),ports:{artwork:{renew:async(artwork)=>artwork},review:{prepare},cart:{commit:refuse}},onClose(){}});
 </script></body></html>`;

test('on a small phone the step’s button stays in view, and leaves the form free with the keyboard open', {
  timeout: 120_000,
}, async (t) => {
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  for (const [width, height, sticks] of [
    [320, 640, true],
    [375, 553, true],
    [390, 480, true],
    [375, 330, false],
    [390, 844, true],
  ] as const) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(30_000);
    await page.goto(`${origin}/#${encodeURIComponent(JSON.stringify({ locale: 'en', config, ...placedLogo }))}`);
    const ui = page.frameLocator('dialog > iframe');
    await ui.locator('.app').waitFor({ timeout: 15000 });
    const label = `${width}×${height}`;
    const button = (name: string) => ui.locator('.panel-footer').getByRole('button', { name, exact: true });
    const check = async (step: string, name: string) => {
      for (const end of [false, true]) {
        await ui.locator('.app').evaluate((app, end) => {
          for (const element of [app.ownerDocument.documentElement, app.querySelector('.panel-content')])
            element?.scrollTo(0, end ? element.scrollHeight : 0);
        }, end);
        const box = await button(name).boundingBox();
        const inView = !!box && box.y >= 0 && box.y + box.height <= height;
        if (sticks) assert.ok(inView, `${label} ${step}${end ? ', scrolled' : ''}: ${JSON.stringify(box)}`);
        else if (!end) assert.equal(inView, false, `${label} ${step}: the page scrolls to it`);
        if (process.env.OUT)
          await page.screenshot({ path: `${process.env.OUT}/${width}x${height}-${step}${end ? '-end' : ''}.png` });
      }
      const free = await ui.locator('.app').evaluate((app) => {
        const { innerHeight } = app.ownerDocument.defaultView as Window;
        return (app.querySelector('.panel-footer')?.getBoundingClientRect().height ?? 0) / innerHeight;
      });
      if (sticks) assert.ok(free < 0.6, `${label} ${step}: the footer takes ${free}`);
    };
    await check('artwork', 'Choose quantities');
    await button('Choose quantities').click();
    // The option is named once: by its only row.
    assert.equal(await ui.locator('.quantity-entry').getByText('Color', { exact: true }).count(), 1, label);
    const fields = ui.locator('input[inputmode=numeric]:enabled');
    await fields.first().fill('9000');
    await fields.last().fill('1');
    const [field, footer] = [await fields.last().boundingBox(), await button('Review').boundingBox()];
    if (sticks)
      assert.ok(field && footer && field.y + field.height <= footer.y, `${label}: the typed field is in view`);
    await check('quantities', 'Review');
    await button('Review').click();
    await ui.locator('.review-size-list').getByText('× 9,000').waitFor();
    await check('review', 'Add to cart');
    await button('Add to cart').click();
    await ui.locator('.cart-submit-error').waitFor();
    assert.equal(
      (await ui.getByText('$90,010.00', { exact: true }).filter({ visible: true }).count()) > 0,
      true,
      label,
    );
    assert.equal(await ui.getByText('Unavailable', { exact: true }).filter({ visible: true }).count(), 0, label);
    await check('refused', 'Add to cart');
    if (sticks)
      for (const control of await ui.locator('.panel-content').locator('button, input, summary, a').all()) {
        if (!(await control.isVisible())) continue;
        await ui.locator('html').evaluate((html) => html.scrollTo(0, 0));
        await control.focus();
        const [at, over] = [await control.boundingBox(), await ui.locator('.panel-footer').boundingBox()];
        assert.ok(at && over && at.y + at.height <= over.y, `${label}: the focused control is above the footer`);
      }
    await page.close();
  }
});
