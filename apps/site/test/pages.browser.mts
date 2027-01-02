import assert from 'node:assert/strict';
import test from 'node:test';
import { LIST_PRICES } from '@insignia/contracts/list-prices';
import { chromium } from 'playwright';
import { startPreview, visit } from './preview.mts';

test('pages offer localized navigation, support and legal information without JavaScript', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ javaScriptEnabled: false });
  for (const [prefix, terms, dpa] of [
    ['', 'terms', 'dpa'],
    ['/nl', 'voorwaarden', 'verwerkersovereenkomst'],
  ]) {
    for (const route of [prefix || '/', prefix + '/privacy', prefix + '/' + terms, prefix + '/support']) {
      const response = await page.goto(origin + route);
      assert.equal(response?.status(), 200, route);
      assert.equal(await page.locator('html').getAttribute('lang'), prefix ? 'nl' : 'en');
      assert.equal(await page.locator('h1').count(), 1);
      const links = await page.locator('footer a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
      for (const target of [
        prefix + '/support',
        prefix + '/privacy',
        prefix + '/' + terms + '#' + dpa,
        (prefix || '/') + '#pricing',
      ]) {
        assert.ok(links.includes(target), route + ' needs ' + target);
      }
    }
  }
});
test('the dated terms name what the plans cost', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  for (const [address, decimal] of [
    ['/terms', '.'],
    ['/nl/voorwaarden', ','],
  ] as const) {
    const terms = await (await fetch(origin + address)).text();
    for (const price of Object.values(LIST_PRICES))
      assert.ok(terms.includes(`US$${price.replace('.', decimal)} `), `${address} needs ${price}`);
  }
});
test('the features list opens on request, also without JavaScript', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto(origin);
  const table = page.locator('.compare table');
  assert.equal(await table.isVisible(), false);
  await page.locator('.compare summary').click();
  assert.equal(await table.isVisible(), true);
});
test('Back restores the language after a section link and a language switch', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  await visit(page, origin);
  await page.getByRole('navigation').getByText('Pricing').click();
  await page.locator('#lang').click();
  await page.waitForURL('**/nl#pricing');
  await page.goBack();
  await page.locator('html[lang=en] h1').waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), 'https://insigniacustomizer.com/');
});

test('every internal link and fragment resolves and theme choice follows page navigation', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ colorScheme: 'light', viewport: { width: 390, height: 844 } });
  await visit(page, origin);
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await page.getByRole('link', { name: 'Support centre' }).click();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.locator('#lang').click();
  await page.waitForURL('**/nl/support');
  await page.getByRole('link', { name: 'Verwerkersovereenkomst', exact: true }).click();
  await page.waitForURL('**/nl/voorwaarden#verwerkersovereenkomst');
  const targets = new Set<string>();
  const links = new Set<string>();
  for (const route of ['/', '/nl', '/privacy', '/nl/privacy', '/terms', '/nl/voorwaarden', '/support', '/nl/support']) {
    await page.goto(origin + route);
    targets.add(route);
    for (const id of await page.locator('[id]').evaluateAll((nodes) => nodes.map((node) => node.id)))
      targets.add(route + '#' + id);
    for (const href of await page
      .locator('a[href]')
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLAnchorElement).href))) {
      if (href.startsWith(origin)) links.add(href.slice(origin.length).replace(/\?demo=\w+/, ''));
      assert.doesNotMatch(href, /apps\.shopify\.com/);
    }
  }
  assert.deepEqual(
    [...links].filter((href) => !targets.has(href)),
    [],
  );
});

test('privacy contents link to the right section on narrow screens', async (t) => {
  const { origin, stop } = await startPreview();
  t.after(stop);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 780 } });
  await visit(page, origin + '/nl/privacy');
  await page.getByRole('link', { name: 'Hoe lang we gegevens bewaren' }).click();
  await page.locator('a[aria-current=location][href="#bewaren"]').waitFor({ timeout: 3000 });
  assert.equal(await page.locator(':target').getAttribute('id'), 'bewaren');
});
