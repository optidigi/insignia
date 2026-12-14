import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editName, fixture, hostSave } from './support/selected-browser.mts';

// Built selected UI + real Polaris: a new store's Function wait (spec §6.2) is said before any publish.
const time = (at: Date) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(at);

test('the editor says when a new store can publish as soon as it opens, before any publish', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const f = await fixture(t, { storePreparingUntil: readyAt.toISOString() });
  await f.open();
  const notice = f.page.locator('s-banner[tone="info"][data-store-preparing]');
  await notice.waitFor();
  assert.equal(
    (await notice.innerText()).trim(),
    `Your store is still being set up for product customization. You can publish from ${time(readyAt)}.`,
  );
  assert.equal(await f.page.getByText(/nothing was published/).count(), 0);
});

test('the editor shows no setup notice once the wait has passed or when the store is ready', {
  timeout: 30000,
}, async (t) => {
  for (const storePreparingUntil of [new Date(Date.now() - 60_000).toISOString(), undefined]) {
    const f = await fixture(t, storePreparingUntil ? { storePreparingUntil } : {});
    await f.open();
    await f.page.getByRole('textbox', { name: /^Placement name/ }).waitFor();
    assert.equal(await f.page.locator('[data-store-preparing]').count(), 0, String(storePreparingUntil));
    assert.equal(await f.page.getByText(/still being set up/).count(), 0);
  }
});

test('after the first draft save starts a new store’s setup, the notice appears without a reload', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.clock.install();
  await f.open();
  // Counted from before the save, so a status read at any point after the wait is named is seen.
  let counting = false;
  let rereads = 0;
  f.page.on('request', (request) => {
    if (counting && request.method() === 'GET' && request.url().endsWith('/api/admin/products/111/config')) rereads++;
  });
  await editName(f.page, 'First save');
  const saved = f.page.waitForResponse((entry) => entry.request().method() === 'PUT');
  await hostSave(f.page);
  assert.equal((await saved).status(), 200);
  const notice = f.page.locator('s-banner[tone="info"][data-store-preparing]');
  assert.equal(await notice.count(), 0, 'The save answered before background creation started');
  // The draft save started Function creation in the background; the editor's next status read names the wait.
  const readyAt = new Date(Date.now() + 35 * 60_000);
  f.setStorePreparingUntil(readyAt.toISOString());
  counting = true;
  await f.page.evaluate(() => Object.assign(window, { samePageForTest: true }));
  // The idle status read runs every 30 s; a tick that finds the save still settling skips, so allow a few.
  for (let tick = 0; tick < 3 && (await notice.count()) === 0; tick++) {
    await f.page.clock.runFor(31_000);
    await notice.waitFor({ timeout: 3000 }).catch(() => undefined);
  }
  assert.ok(rereads > 0, 'The notice came from the background status read, not a reload');
  await notice.waitFor();
  assert.equal(
    (await notice.innerText()).trim(),
    `Your store is still being set up for product customization. You can publish from ${time(readyAt)}.`,
  );
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'First save');
  assert.equal(await f.page.evaluate(() => 'samePageForTest' in window), true, 'No reload');
});

// Blind review (staging, 2026-12-14): with the setup notice shown, the canvas's Measure image button sat below the
// viewport. The editor was one viewport high beneath the host's notices, so the page scrolled by the notice's height.
for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
]) {
  test(`the canvas controls stay in view at ${viewport.width}×${viewport.height}, with or without the setup notice`, {
    timeout: 45000,
  }, async (t) => {
    for (const storePreparingUntil of [new Date(Date.now() + 20 * 60_000).toISOString(), undefined]) {
      const f = await fixture(t, storePreparingUntil ? { storePreparingUntil } : {});
      await f.page.setViewportSize(viewport);
      await f.open();
      if (storePreparingUntil) await f.page.locator('[data-store-preparing]').waitFor();
      const ruler = f.page.locator('.placement-canvas-ruler');
      await ruler.waitFor();
      const zoom = f.page.locator('.placement-zoom-controls');
      const label = storePreparingUntil ? 'with the notice' : 'without the notice';
      for (const control of [ruler, zoom]) {
        const box = await control.boundingBox();
        assert.ok(box, label);
        assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `${label}: ${JSON.stringify(box)}`);
      }
      assert.deepEqual(
        await f.page.evaluate(() => ({ scrollY, overflow: document.documentElement.scrollHeight - innerHeight })),
        { scrollY: 0, overflow: 0 },
        `${label}: the editor page does not scroll`,
      );
    }
  });
}

// Blind review (staging, 2026-12-14): Publish › Publish during the store's setup closed the review and the refusal
// appeared at the top of the page, out of view, so nothing seemed to happen.
test('a publish refused while the store is set up brings its one explanation into view and focus', {
  timeout: 30000,
}, async (t) => {
  const readyAt = new Date(Date.now() + 20 * 60_000);
  const f = await fixture(t, { storePreparingUntil: readyAt.toISOString(), shopifyModal: true });
  // Short enough that the editor's minimum height makes the page scroll, as an embedded admin frame can.
  await f.page.setViewportSize({ width: 1280, height: 480 });
  await f.page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'POST' && route.request().postDataJSON().action === 'publish'
      ? route.fulfill({
          status: 422,
          json: {
            kind: 'invalid',
            code: 'STORE_PREPARING',
            noEffect: true,
            readyAt: readyAt.toISOString(),
            message: 'Your store is getting ready for customization.',
          },
        })
      : route.fallback(),
  );
  await f.open();
  await editName(f.page, 'Refused while preparing');
  await f.page.locator('[data-shopify-host-save-bar]').waitFor({ state: 'attached' });
  await f.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  assert.ok((await f.page.evaluate(() => scrollY)) > 0, 'The merchant is looking further down the page');
  await f.page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish setup' });
  await modal.getByRole('button', { name: 'Publish', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  const text = `Your store is still being set up for product customization, so nothing was published. You can publish again from ${time(readyAt)}.`;
  const refusal = f.page.locator('[data-refusal-notice]');
  await f.page.waitForFunction(() => document.activeElement?.matches('[data-refusal-notice]'));
  assert.equal((await refusal.innerText()).trim(), text);
  assert.equal(await f.page.getByText(/still being set up/).count(), 1, 'One message: the refusal replaces the notice');
  const box = await refusal.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 480, `In view: ${JSON.stringify(box)}`);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Refused while preparing');
});
