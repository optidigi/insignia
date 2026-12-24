import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, firefox, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';

// The artwork window opens as soon as the position is known (#1298).
const root = fileURLToPath(new URL('../', import.meta.url));
const engines = [chromium, firefox];
const browsers = new Map<string, Browser>();
let origin: string;
let vite: ViteDevServer | undefined;
let cacheDir: string;

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'insignia-add-artwork-'));
  vite = await createServer({ root, cacheDir, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await vite.listen();
  const url = vite.resolvedUrls?.local[0];
  assert.ok(url, 'the demo should expose its loopback URL');
  origin = url.replace(/\/$/, '');
  for (const engine of engines) browsers.set(engine.name(), await engine.launch({ headless: true }));
});
after(async () => {
  for (const browser of browsers.values()) await browser.close();
  await vite?.close();
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

const add = (page: Page) => page.getByRole('button', { name: 'Add artwork', exact: true }).first();
const positions = (page: Page) => page.getByRole('dialog', { name: 'Choose position', exact: true });
const artworkFor = (page: Page, name: string) => page.getByRole('dialog', { name: `Artwork for ${name}`, exact: true });
const card = (page: Page, name: string) => page.locator('.print-card', { hasText: name });
/** Closing the window, or choosing in it, ends on the heading of the new position's card. */
const onCard = async (page: Page, name: string) => {
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  await card(page, name).locator('.print-card-heading:focus').waitFor();
};

for (const engine of engines) {
  const open = async (scenario: string, viewport = { width: 1280, height: 800 }) => {
    const browser = browsers.get(engine.name());
    assert.ok(browser);
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(20_000);
    await page.goto(`${origin}/?scenario=${scenario}`, { timeout: 60_000 });
    await add(page).waitFor();
    return page;
  };

  test(`${engine.name()}: the artwork window follows the chosen position, by keyboard`, async () => {
    const page = await open('front-only');
    try {
      await add(page).press('Enter');
      const left = positions(page).getByRole('button', { name: /^Left chest/ });
      await left.press('Enter');
      // The title names the position and takes the focus, so a second Enter presses nothing.
      await artworkFor(page, 'Left chest').locator('h2:focus').waitFor();
      await page.keyboard.press('Enter');
      assert.equal(await artworkFor(page, 'Left chest').isVisible(), true);
      await page.keyboard.press('Escape');
      await onCard(page, 'Left chest');
      assert.equal(await page.locator('.print-card').count(), 1);
      assert.equal(await positions(page).count(), 0, 'Escape closes everything');

      // One position is left, so the window opens directly. An earlier image lands on that position.
      await page.locator('.add-print').click();
      await artworkFor(page, 'Centre front').locator('.artwork-library button').first().click();
      await onCard(page, 'Centre front');
      assert.equal(await card(page, 'Centre front').locator('.artwork-choice img').count(), 1);
      assert.equal(await card(page, 'Left chest').locator('.artwork-choice img').count(), 0);

      // Removing the empty position and adding it again gives one position.
      await card(page, 'Left chest').locator('.print-card-heading').click();
      await card(page, 'Left chest').getByRole('button', { name: 'Remove', exact: true }).click();
      await card(page, 'Left chest').waitFor({ state: 'detached' });
      await page.locator('.add-print').click();
      await artworkFor(page, 'Left chest').locator('.later-button').click();
      await onCard(page, 'Left chest');
      assert.equal(await page.locator('.print-card').count(), 2);
      await card(page, 'Centre front').locator('.print-card-heading').click();

      // The button of an existing card still opens the window and gets the focus back.
      await card(page, 'Centre front').locator('.artwork-choice').click();
      await artworkFor(page, 'Centre front').locator('.icon-button').click();
      await card(page, 'Centre front').locator('.artwork-choice:focus').waitFor();
    } finally {
      await page.close();
    }
  });

  test(`${engine.name()}: an only position opens the window directly, and closing it leaves one empty position`, async () => {
    const page = await open('staff-polo', { width: 320, height: 640 });
    try {
      await add(page).click();
      await artworkFor(page, 'Left chest').locator('h2:focus').waitFor();
      await artworkFor(page, 'Left chest').locator('.icon-button').click();
      await onCard(page, 'Left chest');
      assert.equal(await page.locator('.print-card').count(), 1);
      // The empty position still holds the step.
      await page.locator('.panel-footer .primary-button').click();
      const issue = page.locator('.validation-summary li');
      assert.equal(await issue.innerText(), 'Choose artwork for Left chest.');
      // A new file lands there.
      await card(page, 'Left chest').locator('.artwork-choice').click();
      await artworkFor(page, 'Left chest')
        .locator('input[type=file]')
        .setInputFiles({
          name: 'own.svg',
          mimeType: 'image/svg+xml',
          buffer: Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><path d="M0 0h90v90z"/></svg>',
          ),
        });
      await card(page, 'Left chest').getByRole('button', { name: 'own.svg Change', exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });

  test(`${engine.name()}: an empty side offers its own position, and "later" lands there`, async () => {
    const page = await open('classic');
    try {
      await add(page).click();
      await positions(page)
        .getByRole('button', { name: /^Left chest/ })
        .click();
      await artworkFor(page, 'Left chest').locator('.later-button').click();
      await onCard(page, 'Left chest');
      await page.locator('.view-tabs').getByRole('button', { name: 'Back', exact: true }).click();
      await page.locator('.empty-hotspot').click();
      await artworkFor(page, 'Centre back').locator('.later-button').click();
      await onCard(page, 'Centre back');
      assert.equal(await page.locator('.print-card').count(), 2);
    } finally {
      await page.close();
    }
  });

  test(`${engine.name()}: the second press of a double press does nothing in the artwork window`, async () => {
    for (const [scenario, width, height] of [
      ['front-only', 1280, 800],
      ['front-only', 390, 844],
      ['staff-polo', 1280, 800],
      ['staff-polo', 390, 844],
    ] as const) {
      const page = await open(scenario, { width, height });
      try {
        if (scenario === 'front-only') await add(page).click();
        const target =
          scenario === 'front-only'
            ? positions(page).getByRole('button', { name: /^Centre front/ })
            : page.locator('#add-first-artwork');
        const box = await target.boundingBox();
        assert.ok(box);
        const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
        const dialog = artworkFor(page, scenario === 'front-only' ? 'Centre front' : 'Left chest');
        await page.mouse.click(x, y);
        await dialog.locator('h2:focus').waitFor();
        await page.mouse.click(x, y);
        await page.waitForTimeout(100);
        const where = `${scenario}, ${width}px`;
        assert.equal(await dialog.isVisible(), true, where);
        assert.equal(await dialog.locator('h2:focus').count(), 1, `${where}: the focus stays on the title`);
        assert.equal(await page.locator('.print-card .artwork-choice img').count(), 0, where);
        // Afterwards the window works as always.
        await dialog.locator('.artwork-library button').first().click();
        await dialog.waitFor({ state: 'detached' });
      } finally {
        await page.close();
      }
    }
  });
}
