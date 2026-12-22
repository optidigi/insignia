import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
let origin: string;
let vite: ViteDevServer | undefined;
let cacheDir: string;
let browser: Browser;
before(async () => {
  // Concurrent suites must not replace each other's optimized dependency cache.
  cacheDir = await mkdtemp(join(tmpdir(), 'insignia-preview-selectors-'));
  vite = await createServer({
    root,
    cacheDir,
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'error',
  });
  await vite.listen();
  const url = vite.resolvedUrls?.local[0];
  assert.ok(url, 'selector fixture should expose its loopback URL');
  origin = url.replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  await vite?.close();
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

test('phone view and colour names fit together, retain full labels and dispatch actual selections', async () => {
  for (const width of [320, 390])
    for (const views of [2, 3, 4])
      for (const palette of ['swatch', 'named', 'missing']) {
        const page = await browser.newPage({ viewport: { width, height: 844 } });
        try {
          await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?views=${views}&palette=${palette}`);
          const select = page.getByRole('combobox', { name: 'Product view', exact: true });
          await select.waitFor({ state: 'visible' });
          assert.equal(await select.locator('option').count(), views);
          assert.equal(await select.getAttribute('title'), 'Front with a very long merchant supplied view name');
          assert.equal(await select.evaluate((el) => getComputedStyle(el).textOverflow), 'ellipsis');
          const trigger = page.locator('.mobile-color-trigger');
          const box = await trigger.boundingBox();
          assert.ok(box && box.height >= 44 && box.width >= 44);
          assert.equal(await trigger.locator('.color-dot').count(), palette === 'swatch' ? 1 : 0);
          if (palette !== 'swatch') {
            assert.ok(
              box.width > 56 && box.width <= 112,
              'named choices get more space than dots without crowding the view',
            );
            assert.equal(
              await trigger.locator('.mobile-option-name').evaluate((el) => el.scrollWidth > el.clientWidth),
              true,
            );
            assert.equal(
              await trigger.locator('.mobile-option-name').evaluate((el) => getComputedStyle(el).textOverflow),
              'ellipsis',
            );
          }
          assert.match(
            (await trigger.getAttribute('aria-label')) ?? '',
            /Warm white with a very long merchant supplied finish name/,
          );
          assert.equal(await page.locator('.preview-toolbar').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
          await trigger.click();
          const dialog = page.getByRole('dialog');
          const navy = dialog.getByRole('button', {
            name: /Midnight navy with a very long merchant supplied finish name/,
          });
          await navy.click();
          await dialog.waitFor({ state: 'hidden' });
          assert.match(
            (await trigger.getAttribute('title')) ?? '',
            /Midnight navy with a very long merchant supplied finish name/,
          );
          await select.selectOption('back');
          assert.equal(await select.inputValue(), 'back');
          assert.equal(await select.getAttribute('title'), 'Back with a very long merchant supplied view name');
          await page.getByRole('img', { name: /Back with a very long merchant supplied view name/ }).waitFor();
        } finally {
          await page.close();
        }
      }
});

test('a one-option product names its option instead of "Selection Selection" on every step', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?views=2&sizes=1&palette=one-option`);
    await page.locator('.app[data-step="0"]').waitFor();
    // No row choice exists: the generic row caption is not shown under the preview.
    assert.equal(await page.locator('.color-section').count(), 0);
    assert.doesNotMatch(await page.locator('.app').innerText(), /Selection/);
    // The preview image's accessible name follows the same caption, not the generic "Selection".
    const preview = page.locator('.garment-stage [role="img"]').first();
    const previewName = (await preview.getAttribute('aria-label')) ?? '';
    assert.match(previewName, /^Color /);
    assert.doesNotMatch(previewName, /Selection/);
    await page.locator('.steps button').nth(1).click();
    await page.locator('.app[data-step="1"]').waitFor();
    const quantities = await page.locator('.app').innerText();
    assert.match(quantities, /Color/);
    assert.match(quantities, /Ice/);
    assert.doesNotMatch(quantities, /Selection/);
    await page.locator('#quantity-white-small').fill('1');
    await page.locator('.panel-footer .primary-button').click();
    await page.locator('.app[data-step="2"]').waitFor();
    const review = await page.locator('.app').innerText();
    assert.match(review, /Color/);
    assert.doesNotMatch(review, /Selection/);
  } finally {
    await page.close();
  }
});

test('desktop retains up to three view tabs and uses a select for four views', async () => {
  for (const views of [1, 2, 3, 4]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?views=${views}`);
      await page.locator('.app').waitFor();
      const viewGroup = page.getByRole('group', { name: 'Product view', exact: true });
      assert.equal(await viewGroup.isVisible(), views === 2 || views === 3);
      assert.equal(await page.getByRole('combobox', { name: 'Product view', exact: true }).isVisible(), views === 4);
      if (views === 2 || views === 3) {
        const back = viewGroup.getByRole('button', { name: /^Back/ });
        await back.press('Space');
        assert.equal(await back.getAttribute('aria-pressed'), 'true');
        await page.getByRole('img', { name: /Back with a very long merchant supplied view name/ }).waitFor();
      }
    } finally {
      await page.close();
    }
  }
});

test('long picker results retain keyboard scrolling and dismissal restores focus to their openers', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
  try {
    await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?longPickers`);
    for (const [trigger, precedingControl, regionName] of [
      [page.locator('.mobile-color-trigger'), page.getByRole('searchbox', { name: 'Search options' }), 'Colour'],
      [page.locator('.add-print'), page.getByRole('combobox', { name: 'View', exact: true }), 'Positions'],
    ] as const) {
      await trigger.press('Enter');
      const results = page.getByRole('dialog').getByRole('region', { name: regionName, exact: true });
      await precedingControl.press('Tab');
      assert.equal(await results.evaluate((list) => document.activeElement === list), true);
      await page.keyboard.press('PageDown');
      await page.waitForFunction((node) => node.scrollTop > 0, await results.elementHandle(), { timeout: 3000 });
      if (regionName === 'Colour') await page.keyboard.press('Escape');
      else await page.mouse.click(1, 1);
      await results.waitFor({ state: 'hidden' });
      await page.waitForFunction((button) => document.activeElement === button, await trigger.elementHandle(), {
        timeout: 3000,
      });
    }
    // The merchant preview's prices are placeholders: its picker names none.
    const prices = page.locator('.position-price:not(:has(svg))');
    await page.locator('.add-print').click();
    assert.match(await prices.first().innerText(), /^From €/);
    await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?longPickers&artworkOnly`);
    await page.locator('.add-print').click();
    assert.deepEqual([...new Set(await prices.allTextContents())], ['']);
  } finally {
    await page.close();
  }
});

test('quantity validation focuses a named summary and lets buyers reach the invalid field', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}/scripts/fixtures/preview-selectors.html`);
    await page.getByRole('button', { name: 'Quantities', exact: true }).click();
    await page.locator('.panel-footer .primary-button').press('Enter');
    const summary = page.getByRole('region', { name: 'Check your design' });
    await summary.waitFor({ timeout: 3000 });
    await page.waitForFunction(() => document.activeElement?.classList.contains('validation-summary'));
    await summary.getByRole('link', { name: 'Enter a quantity.' }).press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'quantity-white-small');
  } finally {
    await page.close();
  }
});

test('quantity options distinguish missing variants from unavailable legacy choices in the accessibility tree', async () => {
  const page = await browser.newPage();
  try {
    for (const [missingSize, message] of [
      ['matrix', 'Not offered'],
      ['legacy', 'Unavailable for this selection'],
    ]) {
      await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?sizes=4&missingSize=${missingSize}`);
      await page.getByRole('button', { name: 'Quantities', exact: true }).click();
      const quantities = page.getByRole('region', { name: 'Quantities', exact: true });
      assert.equal(await quantities.count(), 1);
      const missing = quantities.locator('.quantity-missing').filter({ hasText: 'XL' });
      assert.match(await missing.ariaSnapshot(), new RegExp(`XL[\\s\\S]*${message}`));
      assert.doesNotMatch(await missing.ariaSnapshot(), /—/);
      assert.match(await missing.innerText(), /—/);
    }
  } finally {
    await page.close();
  }
});
