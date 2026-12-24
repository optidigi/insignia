import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

/** #1301: Review names, in one line under its heading, the items that leave the cart; else it says nothing about them. */
test('Review says how many items leave the cart, right under its heading, in six languages', async (t) => {
  const html = (query: URLSearchParams) => {
    const quote = {
      currency: 'USD',
      exponent: 2,
      totalMinor: '3000',
      customizedQuantity: 2,
      leavingQuantity: Number(query.get('leaving')),
      groups: [{ id: 'own', editable: true, label: 'Shirt', quantity: 2, baseTotalMinor: '2000', totalMinor: '3000' }],
      currentGroupId: 'own',
    };
    const design = { id: 'own', prints: placedLogo.initialPrints, quantities: { 'white:small': 2 } };
    return `<!doctype html><html><body><p>Shopify product page</p><script type="module">
 import {createDesignerFrame} from '/host.js';
 window.frame=createDesignerFrame({config:${JSON.stringify(designerProduct)},locale:'${query.get('locale')}',...${JSON.stringify(query.has('edit') ? { initialArtworks: placedLogo.initialArtworks, initialDesign: design, initialBaseline: design } : placedLogo)},ports:{artwork:{upload:()=>new Promise(()=>{})},review:{prepare:async(request)=>{const expiresAt=new Date(Date.now()+600000).toISOString();window.frame.review({...${JSON.stringify(quote)},expiresAt},request);return{expiresAt}}},cart:{commit:()=>new Promise(()=>{})}},onClose(){}});
 </script></body></html>`;
  };
  const { browser, origin } = await openShop(t, chromium, (url) => html(url.searchParams), await designerScripts());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const frame = page.frameLocator('dialog > iframe');
  const line = frame.locator('.review-leaving');
  const review = async (locale: string, leaving: number, edit = false) => {
    await page.goto(`${origin}/products/shirt?locale=${locale}&leaving=${leaving}${edit ? '&edit' : ''}`);
    await frame.locator('.app').waitFor({ timeout: 20_000 });
    await frame.locator('.steps button').nth(1).click();
    await frame.locator('#quantity-white-small').fill(edit ? '3' : '2');
    await frame.locator('.steps button').nth(2).click();
    await frame.locator('.panel-footer .primary-button:enabled').waitFor();
  };
  for (const [locale, text] of [
    ['en', 'Adding this item removes 2 items from your cart.'],
    ['nl', 'Als je dit artikel toevoegt, worden 2 artikelen uit je winkelwagen verwijderd.'],
    ['de', 'Wenn Sie diesen Artikel hinzufügen, werden 2 Artikel aus Ihrem Warenkorb entfernt.'],
    ['fr', 'L’ajout de cet article retire 2 articles de votre panier.'],
    ['es', 'Al añadir este artículo se eliminan 2 artículos de tu carrito.'],
    ['it', 'Se aggiungi questo articolo, vengono rimossi 2 articoli dal carrello.'],
  ] as const) {
    await review(locale, 2);
    assert.equal(await line.innerText(), text);
    const box = await line.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `${locale} fits a phone`);
  }
  await review('en', 1);
  assert.equal(await line.innerText(), 'Adding this item removes 1 item from your cart.');
  const [heading, said, artwork] = await Promise.all([
    frame.getByRole('heading', { name: 'Review', exact: true }).first().boundingBox(),
    line.boundingBox(),
    frame.locator('.review-section').first().boundingBox(),
  ]);
  assert.ok(heading && said && artwork && heading.y < said.y && said.y < artwork.y, 'under the heading, above Artwork');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await review('en', 1, true);
  assert.equal(await line.innerText(), 'Updating this item removes 1 other item from your cart.');
  await review('en', 0);
  assert.equal(await line.count(), 0);
  assert.equal(await frame.getByText(/from your cart/).count(), 0);
});
