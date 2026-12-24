import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

const languages = {
  en: 'Sold out',
  nl: 'Uitverkocht',
  de: 'Ausverkauft',
  fr: 'Épuisé',
  es: 'Agotado',
  it: 'Esaurito',
};
const [row] = designerProduct.colors;
/** One option with a choice that is sold out and one that can't be bought for another reason. */
const product = (choices: string[]) => ({
  ...designerProduct,
  sizes: choices.map((label, at) => ({ id: `c${at}`, label })),
  colors: [
    {
      ...row,
      name: 'Selection',
      nameSource: 'generic-selection',
      availableSizeIds: choices.flatMap((_, at) => (at === 1 || at === 2 ? [] : [`c${at}`])),
    },
  ],
  variantMatrix: choices.map((_, at) => ({
    rowId: 'white',
    columnId: `c${at}`,
    variantId: `${101 + at}`,
    available: at !== 1 && at !== 2,
    ...(at === 1 ? { soldOut: true } : {}),
  })),
  optionPresentation: {
    rowOption: { label: 'Selection', labelSource: 'generic-selection', display: 'named-choice' },
    columnOption: { label: 'Color' },
  },
});
const layouts = {
  grid: ['Ice', 'Dawn', 'Powder', 'Electric', 'Sunset'],
  list: ['Ice', 'Dawn', 'Powder with a long name', 'Electric'],
  compact: ['Ice', 'Dawn', 'Powder'],
};
const detail = 'Left sleeve above the elbow, Back, Supercalifragilisticexpialidocious · Ice, Powder +4';
const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 const prepare=async(request)=>{
  const row={quantity:2,totalMinor:'2400',baseTotalMinor:'2000',label:'Classic T-shirt',editable:true};
  frame.review({currency:'USD',exponent:2,customizedQuantity:4,totalMinor:'4800',currentGroupId:'b',
   groups:[{...row,id:'a',detail:${JSON.stringify(detail)}},{...row,id:'b',detail:'Front · Ice'}]},request);
  return{expiresAt:new Date(Date.now()+3600000).toISOString()};
 };
 const frame=createDesignerFrame({...JSON.parse(decodeURIComponent(location.hash.slice(1))),ports:{artwork:{renew:async(artwork)=>artwork},review:{prepare},cart:{}},onSelectQuoteGroup(){},onClose(){}});
 </script></body></html>`;

test('a sold-out choice says so once, in its box, on the smallest phone and a wide screen in every language', {
  timeout: 120_000,
}, async (t) => {
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  await Promise.all(
    Object.entries(languages).map(async ([locale, soldOut]) => {
      const page = await browser.newPage({ viewport: { width: 320, height: 640 }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(15_000);
      for (const [layout, choices] of Object.entries(layouts)) {
        const label = `${locale} ${layout}`;
        await page.setViewportSize({ width: 320, height: 640 });
        await page.goto('about:blank');
        await page.goto(
          `${origin}/#${encodeURIComponent(JSON.stringify({ locale, config: { ...product(choices), locale }, ...placedLogo }))}`,
        );
        const ui = page.frameLocator('dialog > iframe');
        await ui.locator('.app').waitFor();
        await ui.locator('.panel-footer .primary-button').click();
        const entry = ui.locator(`.quantity-entry-${layout}`);
        await entry.waitFor();
        const words = entry.getByText(soldOut, { exact: true });
        assert.equal(await words.count(), 1, `${label}: only the choice without stock`);
        assert.equal((await entry.ariaSnapshot()).split(soldOut).length, 2, `${label}: heard once`);
        assert.equal(await entry.locator('input:enabled').count(), choices.length - 2, label);
        // As it is, with text twice as large, and beside the picture.
        for (const [size, width] of [
          ['', 320],
          ['26px', 320],
          ['', 1280],
        ] as const) {
          await page.setViewportSize({ width, height: 640 });
          const fit = await words.evaluate(async (element: HTMLElement, size) => {
            element.style.fontSize = size;
            // The new size of the text and of the window are there a few frames later.
            await new Promise((done) => setTimeout(done, 300));
            await new Promise(requestAnimationFrame);
            const range = document.createRange();
            range.selectNodeContents(element);
            const [text, box] = [range.getBoundingClientRect(), element.getBoundingClientRect()];
            return {
              inside: text.left >= box.left && text.right <= box.right && text.bottom <= box.bottom + 1,
              onPage: box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth,
              height: text.height,
            };
          }, size);
          assert.ok(fit.inside && fit.onPage, `${label} ${width} ${size}: ${JSON.stringify(fit)}`);
          if (!size) assert.ok(fit.height < 24, `${label} ${width}: on one line, ${fit.height}`);
        }
        if (layout === 'compact') continue;
        const contrast = await words.evaluate((element) => {
          const style = getComputedStyle(element);
          const light = (color: string) => {
            const [r = 0, g = 0, b = 0] = (color.match(/[\d.]+/g) ?? []).map((value) => {
              const part = Number(value) / 255;
              return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const [text, back] = [light(style.color), light(style.backgroundColor)];
          return (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05);
        });
        assert.ok(contrast >= 4.5, `${label}: contrast ${contrast}`);
      }
      await page.close();
    }),
  );
});

test('long placement names stay inside their Review row on the smallest phone', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(15_000);
  await page.goto(
    `${origin}/#${encodeURIComponent(JSON.stringify({ locale: 'en', config: product(layouts.grid), ...placedLogo }))}`,
  );
  const ui = page.frameLocator('dialog > iframe');
  await ui.locator('.app').waitFor();
  await ui.locator('.panel-footer .primary-button').click();
  await ui.locator('input[inputmode=numeric]:enabled').first().fill('2');
  await ui.locator('.panel-footer .primary-button').click();
  const long = ui.locator('.review-group-row').filter({ hasText: detail });
  await long.waitFor();
  const { info, total, wide } = await long.evaluate((element) => ({
    info: element.querySelector('.review-group-detail')!.getBoundingClientRect().right,
    total: element.querySelector('.review-group-total')!.getBoundingClientRect().left,
    wide: document.documentElement.scrollWidth,
  }));
  assert.ok(info <= total && wide <= 320, JSON.stringify({ info, total, wide }));
});
