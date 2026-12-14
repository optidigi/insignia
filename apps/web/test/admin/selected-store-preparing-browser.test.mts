import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './support/selected-browser.mts';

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
