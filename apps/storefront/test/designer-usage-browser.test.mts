import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';
import { required } from './support.mts';

const [chest] = designerProduct.positions;
const config = {
  ...designerProduct,
  artworkLater: true,
  positions: [
    { ...chest, movementArea: { x: 50, y: 50, width: 60, height: 60 }, printAreasMm: [{ width: 200, height: 200 }] },
    { ...chest, id: 'back', name: 'Back' },
  ],
};
const artworks = [{ ...placedLogo.initialArtworks[0], pixels: { width: 60, height: 60 } }];
const design = {
  id: 'design',
  quantities: { 'white:small': 1 },
  prints: [required(placedLogo.initialPrints[0]), { id: 'back', method: 'print', size: 0, artworkId: 'later' }],
};

const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 const query=new URL(location.href).searchParams;
 globalThis.insigniaUsage='/apps/insignia';
 globalThis.insigniaUsageDetails=!query.has('old');
 const designs=query.has('cart')
  ?{requiresCartReview:true,initialDesign:${JSON.stringify(design)},initialBaseline:${JSON.stringify({ ...design, quantities: { 'white:small': 2 } })}}
  :{resumeDraft:${JSON.stringify(design)}};
 const review={prepare:async(request)=>{
  const total={quantity:1,totalMinor:'1000',baseTotalMinor:'1000'};
  live.review({currency:'USD',exponent:2,totalMinor:'1000',customizedQuantity:1,currentGroupId:'g',groups:[{id:'g',label:'Shirt',...total}]},request);
  return{expiresAt:new Date(Date.now()+3600000).toISOString()}}};
 const live=createDesignerFrame({config:${JSON.stringify(config)},locale:query.get('locale')??'nl-BE',initialArtworks:${JSON.stringify(artworks)},...designs,
  ports:{artwork:{renew:async(artwork)=>artwork},review,draft:{changed(){},reverted(){}},cart:{otherLines:async()=>0,
   commit:async({requestId,design,operation})=>({kind:'applied',requestId,designId:design.id,operation,authority:'local-preview'})}},
  onClose(){}});
 globalThis.live=live;
 window.addEventListener('message',({data})=>{if(data==='told')globalThis.told=true});
 </script></body></html>`;

/** Each page is one shopper. */
async function shop(t: Parameters<typeof openShop>[0]) {
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  return async (query: string, userAgent?: string) => {
    const page = await browser.newPage(userAgent ? { userAgent } : {});
    page.setDefaultTimeout(10_000);
    const reports: unknown[] = [];
    await page.route('**/v1/usage', async (route) => {
      reports.push(route.request().postDataJSON());
      await route.fulfill({ status: 204 });
    });
    await page.goto(`${origin}/?${query}`);
    const ui = page.frameLocator('dialog > iframe');
    await ui.locator('.app').waitFor();
    return {
      ui,
      /** What leaving the page does first, once the page has heard all that the Designer told it. */
      async leave() {
        await ui.locator('.app').evaluate(() => requestAnimationFrame(() => window.parent.postMessage('told', '*')));
        await page.waitForFunction('globalThis.told');
        await page.evaluate("globalThis.told=false;window.dispatchEvent(new Event('pagehide'))");
      },
      back: () => page.evaluate(() => void window.dispatchEvent(new Event('pageshow'))),
      async reported(count: number) {
        for (let tries = 0; reports.length < count && tries < 100; tries++) await page.waitForTimeout(50);
        return reports.splice(0);
      },
    };
  };
}

const PHONE = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/150.0 Mobile Safari/537.36';

test('a saved design counts as offered once, and its low resolution only once the shopper goes on with it', async (t) => {
  const visit = await shop(t);
  const fresh = await visit('locale=en', PHONE);
  const opened = { code: 'opened', device: 'phone', language: 'en', from: 'saved_design' };
  assert.deepEqual(await fresh.reported(1), [opened]);
  await fresh.ui.getByRole('button', { name: 'Start a new customization', exact: true }).click();
  await fresh.leave();
  assert.deepEqual(await fresh.reported(1), [{ code: 'left_artwork', device: 'phone', used: ['started_new'] }]);
  await fresh.back();
  assert.deepEqual(await fresh.reported(1), [{ code: 'opened', device: 'phone', language: 'en' }]);

  const again = await visit('locale=en');
  assert.deepEqual(await again.reported(1), [{ ...opened, device: 'computer' }]);
  await again.ui.getByRole('button', { name: 'Continue', exact: true }).click();
  await again.ui.locator('.print-card-heading').first().waitFor();
  await again.leave();
  assert.deepEqual(await again.reported(1), [{ code: 'left_artwork', device: 'computer', used: ['low_resolution'] }]);
});

test('a design from the cart is added with what it uses', async (t) => {
  const visit = await shop(t);
  const { ui, reported } = await visit('cart&locale=en');
  assert.deepEqual(await reported(1), [{ code: 'opened', device: 'computer', language: 'en', from: 'cart' }]);
  await ui.getByRole('button', { name: 'Choose quantities', exact: true }).click();
  await ui.getByRole('button', { name: 'Review', exact: true }).last().click();
  await ui.getByRole('button', { name: 'Update cart', exact: true }).click();
  assert.deepEqual(await reported(1), [
    { code: 'added_to_cart', device: 'computer', used: ['low_resolution', 'several_placements', 'artwork_later'] },
  ]);
});

test('another language than ours is left out, and a server that doesn’t take details gets none', async (t) => {
  const visit = await shop(t);
  assert.deepEqual(await (await visit('cart&locale=pt-BR')).reported(1), [
    { code: 'opened', device: 'computer', from: 'cart' },
  ]);
  const old = await visit('cart&old');
  assert.deepEqual(await old.reported(1), [{ code: 'opened' }]);
  await old.leave();
  assert.deepEqual(await old.reported(1), [{ code: 'left_artwork' }]);
});
