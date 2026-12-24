import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

// Buyer test-round findings before the resubmission: layout, names and messages on the selector fixture.
const root = fileURLToPath(new URL('../', import.meta.url));
let origin: string;
let vite: ViteDevServer | undefined;
let cacheDir: string;
let browser: Browser;

before(async () => {
  // Concurrent suites must not replace each other's optimized dependency cache.
  cacheDir = await mkdtemp(join(tmpdir(), 'insignia-designer-layout-'));
  vite = await createServer({ root, cacheDir, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await vite.listen();
  const url = vite.resolvedUrls?.local[0];
  assert.ok(url, 'the fixture should expose its loopback URL');
  origin = url.replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  await vite?.close();
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function open(query: string, viewport = { width: 1280, height: 800 }): Promise<Page> {
  const page = await browser.newPage({ viewport });
  await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?views=2&${query}`);
  await page.locator('.app[data-step="0"]').waitFor();
  return page;
}
async function toQuantities(page: Page) {
  await page.locator('.steps button').nth(1).click();
  await page.locator('.app[data-step="1"]').waitFor();
}

test('T1-5: an error under a quantity leaves its − and + buttons where they were', async () => {
  for (const width of [1280, 390]) {
    const page = await open('', { width, height: 844 });
    try {
      await toQuantities(page);
      const increase = page.getByRole('button', { name: /Increase/ }).first();
      const before = await increase.boundingBox();
      await page.locator('#quantity-white-small').fill('1.5');
      await page.locator('.quantity-error').waitFor();
      assert.deepEqual(await increase.boundingBox(), before, `${width}px`);
    } finally {
      await page.close();
    }
  }
});

test('T4-1: a phone held sideways keeps a compact footer and each focused quantity above it', async () => {
  const page = await open('sizes=2', { width: 844, height: 390 });
  try {
    const footer = page.locator('.panel-footer');
    const footerHeight = async () => (await footer.boundingBox())?.height ?? Infinity;
    assert.ok((await footerHeight()) <= 80, `footer is ${await footerHeight()}px`);
    await toQuantities(page);
    assert.ok((await footerHeight()) <= 80, `footer is ${await footerHeight()}px`);
    const inputs = page.locator('input[inputmode="numeric"]:enabled');
    for (let index = 0; index < (await inputs.count()); index++) {
      await inputs.nth(index).focus();
      await page.waitForTimeout(50);
      const box = await inputs.nth(index).boundingBox();
      const top = (await footer.boundingBox())?.y ?? 0;
      assert.ok(
        box && box.y + box.height <= top,
        `quantity ${index} ends at ${box && box.y + box.height}, footer at ${top}`,
      );
    }
  } finally {
    await page.close();
  }
});

test('T3a-2: the per-item price says "from" only when variant prices differ', async () => {
  for (const [query, label] of [
    ['missingSize=matrix', 'Per item'],
    ['missingSize=matrix&variedPrices', 'Per item, from'],
  ] as const) {
    const page = await open(query);
    try {
      assert.equal(await page.locator('.footer-price > span').innerText(), label, query);
    } finally {
      await page.close();
    }
  }
});

test('T4-5: the step panel shows a clear focus ring, and each Review Edit button has its own name', async () => {
  const page = await open('productionOption');
  try {
    // A keyboard step change moves focus to the step's panel.
    await page.locator('.panel-footer .primary-button').focus();
    await page.keyboard.press('Enter');
    await page.locator('#design-controls:focus').waitFor();
    const ring = await page
      .locator('#design-controls')
      .evaluate((panel) => [getComputedStyle(panel).outlineStyle, getComputedStyle(panel).outlineWidth]);
    assert.deepEqual(ring, ['solid', '3px']);

    await page.locator('#quantity-white-small').fill('2');
    await page.locator('.panel-footer .primary-button').click();
    await page.locator('.app[data-step="2"]').waitFor();
    const names = await page
      .locator('.review-section .text-action')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent));
    assert.deepEqual(names, ['Edit Finish', 'Edit artwork', 'Edit quantities']);
  } finally {
    await page.close();
  }
});

test('T5-4: with no artwork left, Review says that artwork is needed and leads to adding it', async () => {
  const page = await open('');
  try {
    await toQuantities(page);
    await page.locator('#quantity-white-small').fill('2');
    await page.locator('.steps button').nth(0).click();
    await page.getByRole('button', { name: 'Remove artwork' }).click();
    await page.locator('#add-first-artwork').waitFor();
    await toQuantities(page);
    await page.locator('.panel-footer .primary-button').click();
    const summary = page.locator('.validation-summary');
    await summary.waitFor();
    assert.equal(await summary.locator('li').innerText(), 'Add artwork to at least one position.');
    await summary.locator('a').click();
    await page.locator('.app[data-step="0"] #add-first-artwork:focus').waitFor();
  } finally {
    await page.close();
  }
});

test('the artwork thumbnail stays inside its box, whatever the shape of the image', async () => {
  const page = await open('');
  try {
    const fits = async (where: string) => {
      const thumb = page.locator('.artwork-thumb:has(img)').first();
      for (const [width, height] of [
        [400, 400],
        [900, 100],
        [100, 900],
      ] as const) {
        const boxes = await thumb.evaluate(
          async (box, svg) => {
            const image = box.querySelector('img') as HTMLImageElement;
            image.src = svg;
            await image.decode();
            const [outer, inner] = [box.getBoundingClientRect(), image.getBoundingClientRect()];
            return {
              above: inner.top - outer.top,
              below: outer.bottom - inner.bottom,
              left: inner.left - outer.left,
              right: outer.right - inner.right,
            };
          },
          `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`,
        );
        assert.deepEqual(boxes, { above: 6, below: 6, left: 6, right: 6 }, `${where}, ${width} × ${height}`);
      }
    };
    await fits('Artwork');
    await toQuantities(page);
    await page.locator('#quantity-white-small').fill('1');
    await page.locator('.steps button').nth(2).click();
    await page.locator('.app[data-step="2"]').waitFor();
    await fits('Review');
  } finally {
    await page.close();
  }
});

test('Review shows an ordered colour on its printed side, and each ordered colour can be pressed (#1297)', async () => {
  for (const [query, width] of [
    ['', 1280],
    ['palette=named', 320],
  ] as const) {
    const page = await open(query, { width, height: 640 });
    page.setDefaultTimeout(10_000);
    try {
      const picture = page.locator('.preview-panel').getByRole('img', { name: /Fixture product/ });
      const alt = async () => (await picture.getAttribute('aria-label')) ?? picture.getAttribute('alt');
      const order = async (color: string, quantity: string) => {
        await toQuantities(page);
        await page.locator(`#quantity-${color}-small`).fill(quantity);
        await page.locator('.steps button').nth(0).click();
      };
      const names = page.locator('.review-option-name');
      const buttons = page.locator('.review-items button');
      await order('white', '4');
      if (width < 780) {
        await page.locator('.mobile-color-trigger').click();
        await page.locator('.color-option').nth(1).click();
      } else await page.locator('.color-section .swatches button').nth(1).click();
      if (width < 780) await page.locator('.view-select select').selectOption('back');
      else await page.locator('.view-tabs button').nth(1).click();
      assert.match(String(await alt()), /Midnight navy.*Back/);
      await page.locator('.steps button').nth(2).click();
      await page.locator('.app[data-step="2"]').waitFor();
      assert.match(String(await alt()), /Warm white.*Front/);
      assert.deepEqual([await names.count(), await buttons.count()], [1, 0], 'one ordered colour is plain text');

      await page.locator('.steps button').nth(0).click();
      await order('navy', '2');
      await page.locator('.steps button').nth(2).click();
      const total = await page.locator('.panel-footer').innerText();
      const pressed = () => buttons.evaluateAll((all) => all.map((button) => button.getAttribute('aria-pressed')));
      assert.deepEqual(await pressed(), ['false', 'true']);
      await buttons.first().focus();
      await page.keyboard.press('Enter');
      await page.locator('.review-items li:first-child [aria-pressed="true"]:focus').waitFor();
      assert.deepEqual(await pressed(), ['true', 'false']);
      assert.match(String(await alt()), /Warm white/);
      assert.equal(await page.locator('.panel-footer').innerText(), total);
      const box = await buttons.first().boundingBox();
      assert.ok(box && box.height >= (width < 780 ? 44 : 36) && box.x + box.width <= width, JSON.stringify(box));
    } finally {
      await page.close();
    }
  }
});
