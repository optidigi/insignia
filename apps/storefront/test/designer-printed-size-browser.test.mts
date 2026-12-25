import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type FrameLocator, type Page } from 'playwright';
import { designerProduct, designerScripts, openShop, placedLogo } from './designer-support.mts';

const names = ['Small', 'Medium', 'Large', 'XL', '2XL', '3XL', '4XL', '5XL'];
/** Sizes of 15, 20, 25… cm wide and four fifths as high. */
const product = (count: number, { movable = false, measured = true, scale = 1 } = {}) => {
  const widths = names.slice(0, count).map((_, index) => (150 + 50 * index) * scale);
  return {
    ...designerProduct,
    positions: [
      {
        ...designerProduct.positions[0],
        width: 10,
        dimensions: widths.map((width) => width / 10),
        methodSizePrices: { print: widths.map(() => 0) },
        sizeLabels: names.slice(0, count),
        sizeBounds: widths.map((_, index) => ({ width: 10 + index, maximumHeight: 10 + index })),
        ...(measured ? { printAreasMm: widths.map((width) => ({ width, height: width * 0.8 })) } : {}),
        ...(movable ? { movementArea: { x: 50, y: 50, width: 60, height: 60 } } : {}),
      },
    ],
  };
};
const logo = { ...placedLogo.initialArtworks[0], width: 300, height: 180 };
const placed = {
  ...placedLogo,
  initialArtworks: [logo, { ...logo, id: 'square', name: 'Square.png', width: 100, height: 100 }],
};
const empty = { initialPrints: [{ ...placedLogo.initialPrints[0], artworkId: null }], initialArtworks: [] };

test('the printed size stands beside every kind of size choice and is said once after a change', async (t) => {
  const html = `<!doctype html><html><body><script type="module">
 import {createDesignerFrame} from '/host.js';
 createDesignerFrame({...JSON.parse(decodeURIComponent(location.hash.slice(1))),ports:{artwork:{renew:async(artwork)=>artwork},cart:{}},onClose(){}});
 </script></body></html>`;
  const { browser, origin } = await openShop(t, chromium, html, await designerScripts());
  const open = async (options: object, run: (ui: FrameLocator, page: Page) => Promise<void>) => {
    const page = await browser.newPage({ viewport: { width: 320, height: 700 } });
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(30_000);
    await page.goto(`${origin}/#${encodeURIComponent(JSON.stringify({ locale: 'en', ...options }))}`);
    const ui = page.frameLocator('dialog > iframe');
    await ui.locator('.app').waitFor({ timeout: 10000 });
    const heading = ui.locator('.print-card-heading');
    if ((await heading.getAttribute('aria-expanded')) !== 'true') await heading.click();
    await run(ui, page);
    await page.close();
  };
  const size = (ui: FrameLocator) => ui.locator('.printed-size, .printed-size-note');

  for (const movable of [false, true])
    for (const count of [1, 3, 5, 8])
      await open({ config: product(count, { movable }), ...placed }, async (ui) => {
        const label = `${count} sizes${movable ? ', movable' : ''}`;
        assert.equal(await size(ui).innerText(), '15 × 9 cm', label);
        if (count === 1) return;
        if (count > 6) await ui.locator('.print-card-body select').first().selectOption('2');
        else await ui.getByRole('button', { name: /^Large/ }).click();
        assert.equal(await size(ui).innerText(), '25 × 15 cm', `${label}, Large`);
        const spoken = ui.locator('[aria-live="polite"]').filter({ hasText: 'Chest: 25 × 15 cm' });
        assert.equal(await spoken.count(), 1, `${label}: said once`);
      });

  // Every change, not only the first, writes the live text once: a second write is read out again.
  await open({ config: product(5), ...placed }, async (ui) => {
    for (const [name, text] of [
      ['Medium', '20 × 12 cm'],
      ['Large', '25 × 15 cm'],
      ['XL', '30 × 18 cm'],
    ] as const) {
      await ui.locator('.app').evaluate((app) => {
        const live = [...app.ownerDocument.querySelectorAll('[aria-live="polite"]')];
        const writes: string[] = [];
        const observer = new MutationObserver((records) => {
          for (const { target } of records) writes.push(target.textContent ?? '');
        });
        for (const region of live) observer.observe(region, { childList: true, characterData: true, subtree: true });
        Object.assign(window, { sizeWrites: writes, sizeObserver: observer });
      });
      await ui.getByRole('button', { name: new RegExp(`^${name}`) }).click();
      await ui.locator('.printed-size').filter({ hasText: text }).waitFor();
      const writes = await ui.locator('.app').evaluate(async () => {
        await new Promise((done) => setTimeout(done, 300));
        const scope = window as unknown as { sizeWrites: string[]; sizeObserver: MutationObserver };
        scope.sizeObserver.disconnect();
        return scope.sizeWrites;
      });
      assert.deepEqual(writes.map((write) => write.trim()).filter(Boolean), [`Chest: ${text}`], name);
    }
  });
  await open({ config: product(3), ...placed }, async (ui) => {
    await ui.locator('.artwork-choice').click();
    await ui.getByRole('button', { name: 'Square.png', exact: true }).click();
    await ui.getByRole('button', { name: 'Square.png Change', exact: true }).waitFor();
    assert.equal(await size(ui).innerText(), '12 × 12 cm', 'another artwork');
  });
  await open({ config: product(3), ...empty }, async (ui) => {
    assert.equal(await size(ui).innerText(), 'Up to 15 × 12 cm');
  });
  await open({ config: product(3, { measured: false }), ...placed }, async (ui) => {
    assert.equal(await size(ui).count(), 0, 'not measured');
    assert.equal(await ui.locator('.width-options legend').innerText(), 'Decoration size');
  });
  // The longest text on the narrowest phone.
  for (const [count, movable] of [
    [1, false],
    [3, false],
    [3, true],
    [8, false],
  ] as const)
    await open(
      { config: product(count, { movable, scale: 8 }), ...(movable ? placed : empty), locale: 'de' },
      async (ui) => {
        const text = await size(ui).innerText();
        assert.equal(text, movable ? '120 × 72 cm' : 'Bis zu 120 × 96 cm');
        const fits = await size(ui).evaluate((element) => {
          const box = element.getBoundingClientRect();
          const card = element.closest('.print-card')?.getBoundingClientRect();
          return !!card && box.left >= card.left && box.right <= card.right && box.width > 0;
        });
        assert.equal(fits, true, `${count} sizes in German`);
      },
    );
});
