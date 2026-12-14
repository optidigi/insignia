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
