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
    for (const viewCount of [2, 3, 4])
      for (const palette of ['swatch', 'named', 'missing']) {
        const page = await browser.newPage({ viewport: { width, height: 844 } });
        try {
          await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?views=${viewCount}&palette=${palette}`);
          const views = page.getByRole('group', { name: 'Product view', exact: true }).getByRole('button');
          await views.first().waitFor();
          assert.equal(await views.count(), viewCount);
          assert.equal(await views.first().getAttribute('title'), 'Front with a very long merchant supplied view name');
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
          await views.nth(1).click();
          assert.equal(await views.nth(1).getAttribute('aria-pressed'), 'true');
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
    assert.equal(await page.locator('.color-section').count(), 0);
    assert.doesNotMatch(await page.locator('.app').innerText(), /Selection/);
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

test('every side has its own button, in one row that slides sideways when the names do not fit', async () => {
  const names = [
    'Vorderseite',
    'Rückseite',
    'Linke Brustseite außen',
    'Linker Ärmel innen',
    'Nackenetikett innen',
    'Kapuze',
    'Rechte Brustseite außen',
    'Donaudampfschifffahrtsgesellschaft',
  ];
  const page = await browser.newPage();
  try {
    for (const [count, palette] of [
      [1, 'swatch'],
      [2, 'swatch'],
      [3, 'swatch'],
      [5, 'swatch'],
      [8, 'swatch'],
      [8, 'named'],
    ] as const) {
      await page.setViewportSize({ width: 320, height: 667 });
      const query = new URLSearchParams([
        ['views', String(count)],
        ['palette', palette],
      ]);
      for (const name of names) query.append('name', name);
      await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?${query}`);
      await page.locator('.app').waitFor();
      const group = page.getByRole('group', { name: 'Product view', exact: true });
      assert.equal(await group.count(), count > 1 ? 1 : 0);
      if (count === 1) continue;
      for (const width of [320, 360, 375, 390, 1280]) {
        await page.setViewportSize({ width, height: 667 });
        const result = await group.evaluate(async (row) => {
          const buttons = [...row.querySelectorAll('button')];
          const box = (element: Element) => element.getBoundingClientRect();
          const inSight = (button: Element) =>
            box(button).left >= box(row).left - 1 && box(button).right <= box(row).right + 1;
          const problems: string[] = [];
          for (const button of buttons) {
            const seen = Math.min(box(button).right, box(row).right) - Math.max(box(button).left, box(row).left);
            if (button !== buttons[0] && seen < 8) problems.push(`${button.title} is out of sight`);
            button.click();
            for (let turn = 0; turn < 100 && button.ariaPressed !== 'true'; turn++)
              await new Promise((resolve) => setTimeout(resolve, 5));
            if (!inSight(button)) problems.push(`${button.title} is chosen but cut off`);
            if (box(button).width < 44 || box(button).height < 44) problems.push(`${button.title} is too small`);
            const options = document.querySelector('.preview-options');
            if (options?.childElementCount && box(row).right > box(options).left) problems.push('controls overlap');
          }
          const page = document.documentElement;
          if (page.scrollWidth > page.clientWidth) problems.push('the page is too wide');
          return problems;
        });
        assert.deepEqual(result, [], `${count} sides, ${palette}, ${width}px`);
        await group
          .getByRole('button')
          .first()
          .click({ position: { x: 5, y: 22 } });
      }
    }
  } finally {
    await page.close();
  }
});

test('the row of sides follows the keyboard, stays still under a mouse and keeps the chosen side in sight', async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 667 } });
  try {
    await page.goto(`${origin}/scripts/fixtures/preview-selectors.html?views=8`);
    const row = page.getByRole('group', { name: 'Product view', exact: true });
    const buttons = row.getByRole('button');
    await buttons.first().waitFor();
    const scrolled = () => row.evaluate((element) => element.scrollLeft);
    const next = await buttons.nth(1).boundingBox();
    assert.ok(next);
    await page.mouse.move(next.x + 10, next.y + 20);
    await page.mouse.down();
    assert.equal(await scrolled(), 0, 'pressing does not move the row away from the pointer');
    await page.mouse.up();
    await page.waitForFunction(() => (document.querySelector('.view-tabs')?.scrollLeft ?? 0) > 0);
    for (let index = 2; index < 8; index++) {
      await page.keyboard.press('Tab');
      const button = buttons.nth(index);
      assert.equal(await button.evaluate((element) => element === document.activeElement), true);
      const [outer, inner] = [await row.boundingBox(), await button.boundingBox()];
      assert.ok(
        outer && inner && inner.x >= outer.x && inner.x + inner.width <= outer.x + outer.width,
        `side ${index}`,
      );
    }
    await page.keyboard.press('Enter');
    await page.getByRole('img', { name: /Side 8/ }).waitFor();
    await page.setViewportSize({ width: 1280, height: 667 });
    await page.waitForFunction(() => innerWidth === 1280);
    await row.evaluate(async (element) => {
      // Only a drawn frame reports the wide row.
      for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame);
      element.scrollLeft = 0;
    });
    await page.setViewportSize({ width: 320, height: 667 });
    await page.waitForFunction(() => {
      const row = document.querySelector('.view-tabs');
      const chosen = row?.querySelector('[aria-pressed="true"]');
      return row && chosen && chosen.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1;
    });
  } finally {
    await page.close();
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
    const summary = page.getByRole('region', { name: 'Check your customization' });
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

for (const grouped of [false, true])
  test(`size-only quantities and review with ${grouped ? 'size-specific' : 'shared'} photos`, async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
    try {
      await page.goto(
        `${origin}/scripts/fixtures/preview-selectors.html?sizeOnly&${grouped ? 'groupPhotos&cartLines=1' : 'otherLines=31'}`,
      );
      await page.locator('.steps button').nth(1).click();
      const entry = page.locator('.quantity-entry');
      await entry.waitFor();
      assert.doesNotMatch(await entry.innerText(), /Selection|Colou?r/i);
      const optionPrefix = grouped ? '' : 'Size ';
      const small = entry.getByRole('textbox', { name: `${optionPrefix}Small quantity`, exact: true });
      const large = entry.getByRole('textbox', { name: `${optionPrefix}Large quantity`, exact: true });
      await large.fill('42');
      await small.fill('1');
      const limit = page.locator('.quantity-cart-limit');
      await limit.waitFor();
      const cause = grouped ? "You've chosen too many different sizes." : 'Your cart is full.';
      assert.equal(await limit.innerText(), `${cause} Clear 1 field and order that separately.`);
      await small.fill('0');
      await limit.waitFor({ state: 'hidden' });
      await page.locator('.panel-footer .primary-button').click();
      const review = page.locator('.review-items');
      await review.waitFor();
      const preview = page.locator('.garment-stage [role="img"]').first();
      assert.match((await preview.getAttribute('aria-label')) ?? '', grouped ? /^Large / : /^Size /);
      assert.match(await review.innerText(), /Large/);
      assert.match(await review.innerText(), /42/);
      assert.doesNotMatch(await review.innerText(), /Small|Selection|Colou?r/i);
    } finally {
      await page.close();
    }
  });
