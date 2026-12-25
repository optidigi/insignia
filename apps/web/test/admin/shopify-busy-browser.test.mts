import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Page, Route } from 'playwright';
import { busyWaits } from './support/busy-waits.mts';
import { editName, fixture, hostSave, methodId } from './support/selected-browser.mts';
import { methodsFixture, saveMethod } from './support/selected-methods-browser.mts';

// Built admin UI + real Polaris; the provider answers 409 BUSY as the server does while Shopify throttles (#451).
const busyText = 'Shopify is busy right now, so nothing was changed. Wait a few seconds and try again.';
const busy = (route: Route) =>
  route.fulfill({
    status: 409,
    headers: { 'Retry-After': '5' },
    json: { error: 'Shopify is busy. Try again in a few seconds.', code: 'BUSY' },
  });
const unavailable = (route: Route) => route.fulfill({ status: 503, json: { error: 'Admin service unavailable' } });

async function openHome(page: Page, base: string) {
  await page.goto(`${base}/admin/home?locale=en`);
  await page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
}

test('Home says Shopify is busy when its products and orders reads were throttled', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const passWaits = await busyWaits(f.page);
  await f.page.route('**/api/admin/products?*', busy);
  await f.page.route('**/api/purchases/v1?*', busy);
  await openHome(f.page, f.base);
  await passWaits(f.page.getByText('Products couldn’t be loaded', { exact: true }));
  await passWaits(f.page.getByText('Orders couldn’t be loaded', { exact: true }));
  assert.equal(await f.page.getByText(busyText, { exact: true }).count(), 2);
  assert.equal(await f.page.getByText('Try again, or open products to continue.').count(), 0);
  assert.equal(await f.page.getByText('Try again, or open orders to continue.').count(), 0);
  assert.equal(await f.page.getByRole('button', { name: 'Retry' }).count(), 2, 'The same read can be retried');
});

test('Home keeps its general failure wording for an unavailable service', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.route('**/api/admin/products?*', unavailable);
  await f.page.route('**/api/purchases/v1?*', unavailable);
  await openHome(f.page, f.base);
  await f.page.getByText('Try again, or open products to continue.', { exact: true }).waitFor();
  await f.page.getByText('Try again, or open orders to continue.', { exact: true }).waitFor();
  assert.equal(await f.page.getByText(busyText, { exact: true }).count(), 0);
});

test('Home says Shopify is busy when its store preferences read was throttled', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const passWaits = await busyWaits(f.page);
  let reads = 0;
  await f.page.route('**/api/admin/preferences', (route) => {
    reads++;
    return busy(route);
  });
  await openHome(f.page, f.base);
  await passWaits(f.page.getByText(busyText, { exact: true }));
  assert.equal(reads, 3, 'Home’s own quiet retries don’t come on top');
  assert.equal(await f.page.getByText('Open the app from your Shopify admin to continue.').count(), 0);
});

test('Methods says Shopify is busy when saving was throttled, keeps the edit and saves the same command again', {
  timeout: 30000,
}, async (t) => {
  const f = await methodsFixture(t, { empty: true });
  const passWaits = await busyWaits(f.page);
  let throttled = 0;
  await f.page.route(/\/api\/admin\/methods(?:\/[^/?]+)?(?:\?.*)?$/, (route) => {
    if (route.request().method() !== 'POST' || throttled === 3) return route.fallback();
    throttled++;
    return busy(route);
  });
  await f.open('/admin/methods/new');
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Embroidery');
  await f.page.getByRole('textbox', { name: 'Price per placement per item', exact: true }).fill('4.50');
  assert.equal((await saveMethod(f.page)).status(), 409);
  await passWaits(f.page.getByText(busyText, { exact: true }));
  assert.equal(throttled, 3);
  assert.equal(await f.page.getByText('These methods could not be saved.', { exact: false }).count(), 0);
  assert.equal(await f.page.getByRole('textbox', { name: /^Method name/ }).inputValue(), 'Embroidery');
  assert.equal(f.writes.length, 0);
  assert.equal((await saveMethod(f.page)).status(), 201);
  await f.page.getByText('Method created.', { exact: true }).waitFor();
  assert.equal(f.records().length, 1);
});

test('a throttled Method copy keeps its dialog open and says Shopify is busy', { timeout: 30000 }, async (t) => {
  const f = await methodsFixture(t);
  const passWaits = await busyWaits(f.page);
  await f.page.route(/\/api\/admin\/methods(?:\/[^/?]+)?(?:\?.*)?$/, (route) =>
    route.request().method() === 'POST' ? busy(route) : route.fallback(),
  );
  await f.open(`/admin/methods/${methodId}`);
  await f.page
    .locator('s-button[icon="duplicate"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const dialog = f.page.locator('s-modal').filter({ hasText: 'Duplicate method' });
  await dialog.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await passWaits(dialog.getByText(busyText, { exact: true }));
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.getByText('Your browser could not save this copy.', { exact: false }).count(), 0);
  assert.equal(f.writes.length, 0);
});

test('Methods keeps its storage-failure wording for an unavailable service', { timeout: 30000 }, async (t) => {
  const f = await methodsFixture(t, { empty: true });
  const passWaits = await busyWaits(f.page);
  let failed = 0;
  await f.page.route(/\/api\/admin\/methods(?:\/[^/?]+)?(?:\?.*)?$/, (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    failed++;
    return unavailable(route);
  });
  await f.open('/admin/methods/new');
  await f.page.getByRole('textbox', { name: /^Method name/ }).fill('Embroidery');
  await f.page.getByRole('textbox', { name: 'Price per placement per item', exact: true }).fill('4.50');
  assert.equal((await saveMethod(f.page)).status(), 503);
  await passWaits(
    f.page.getByText('These methods could not be saved. Keep this page open and try again.', { exact: true }),
  );
  assert.equal(failed, 2, 'sent once more by itself');
  assert.equal(await f.page.getByText(busyText, { exact: true }).count(), 0);
});

test('Methods says Shopify is busy when loading was throttled', { timeout: 30000 }, async (t) => {
  const f = await methodsFixture(t);
  const passWaits = await busyWaits(f.page);
  await f.page.route('**/api/admin/methods?view=catalog', busy);
  await f.page.goto(`${f.base}/admin/methods?locale=en`);
  await passWaits(f.page.getByText(busyText, { exact: true }));
  assert.equal(await f.page.getByText('Methods could not be loaded.').count(), 0);
  await f.page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
});

test('Translations says Shopify is busy when loading was throttled', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const passWaits = await busyWaits(f.page);
  await f.page.route('**/api/admin/preferences', busy);
  await f.page.goto(`${f.base}/admin/settings/translations?locale=en`);
  await passWaits(f.page.getByText('Translations couldn’t load', { exact: true }));
  await f.page.getByText(busyText, { exact: true }).waitFor();
  assert.equal(await f.page.getByText('Your saved text hasn’t been changed. Try again to load it.').count(), 0);
});

test('Translations says Shopify is busy when saving was throttled and keeps the edit', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const passWaits = await busyWaits(f.page);
  await f.page.route('**/api/admin/preferences', (route) =>
    route.request().method() === 'POST' ? busy(route) : route.fallback(),
  );
  await f.page.goto(`${f.base}/admin/settings/translations?locale=en`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await f.page.getByRole('button', { name: 'Navigation' }).click();
  const field = f.page.getByRole('textbox', { name: 'English text' }).first();
  await field.fill('Logo');
  await f.page.locator('ui-save-bar button[variant="primary"]').evaluate((button: HTMLButtonElement) => button.click());
  await passWaits(f.page.getByText('Text couldn’t be saved', { exact: true }));
  await f.page.getByText(busyText, { exact: true }).waitFor();
  assert.equal(await f.page.getByText('Your changes are still here. Try saving again.').count(), 0);
  assert.equal(await field.inputValue(), 'Logo');
});

type Step = 'save' | 'publish';
const publishBusyText =
  'Shopify is busy right now, so this setup was not published. Your work and the previous published setup are kept. Wait a few seconds and try again.';
/** The product editor, where the first `times` requests of `step` find Shopify busy. */
async function busyEditor(t: TestContext, step: Step, times: number) {
  const f = await fixture(t);
  const passWaits = await busyWaits(f.page);
  const sent = { save: 0, publish: 0 };
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const action: unknown = JSON.parse(route.request().postData() ?? '{}').action;
    if (action !== 'save' && action !== 'publish') return route.fallback();
    return ++sent[action] <= times && action === step ? busy(route) : route.fallback();
  });
  await f.open();
  const modal = f.page.locator('s-modal').filter({ hasText: 'Publish customization?' });
  return {
    ...f,
    passWaits,
    sent,
    modal,
    confirm: modal.getByRole('button', { name: 'Publish', exact: true }),
    error: modal.getByText(publishBusyText, { exact: true }),
    recorded: () => f.mutations.filter((entry) => JSON.parse(entry.body).action === 'publish').length,
    openReview: () =>
      f.page
        .locator('s-button[slot="primary-action"]')
        .filter({ hasText: /^Publish$/ })
        .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click()),
  };
}
const live = (page: Page) =>
  page.locator('.placement-notice').getByText('Published. This setup is now live.', { exact: true });
const saveBarShown = (page: Page) =>
  page.evaluate(() => window.saveBarEvents.findLast(([kind]) => kind === 'show' || kind === 'hide')?.[0] === 'show');

for (const step of ['save', 'publish'] as const) {
  test(`a publish whose ${step} finds Shopify busy twice just takes longer`, { timeout: 30000 }, async (t) => {
    const f = await busyEditor(t, step, 2);
    await f.openReview();
    await f.confirm.click();
    await f.passWaits(live(f.page));
    assert.equal(f.sent[step], 3);
    assert.equal(f.recorded(), 1);
  });

  test(`a publish whose ${step} stays busy says so, and the next click publishes`, { timeout: 30000 }, async (t) => {
    const f = await busyEditor(t, step, 3);
    await editName(f.page, 'Left chest');
    await f.openReview();
    await f.confirm.click();
    await f.passWaits(f.error);
    assert.equal(f.sent[step], 3);
    assert.equal(f.recorded(), 0);
    assert.equal(
      await f.page.getByRole('button', { name: /^(Retry|Reload current draft|Discard changes and reload)$/ }).count(),
      0,
    );
    // A draft that was saved before the publish found Shopify busy no longer counts as unsaved.
    assert.equal(await saveBarShown(f.page), step === 'save');
    await f.confirm.click();
    await live(f.page).waitFor();
    assert.equal(await f.error.count(), 0);
    assert.equal(f.recorded(), 1);
    assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.name, 'Left chest');
  });
}

test('a save that finds Shopify busy keeps the edits, and Save works again', { timeout: 30000 }, async (t) => {
  const f = await busyEditor(t, 'save', 3);
  await editName(f.page, 'Left chest');
  await hostSave(f.page);
  await f.passWaits(f.page.getByText(busyText, { exact: true }));
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Left chest');
  assert.equal(
    await f.page.getByRole('button', { name: /^(Retry|Reload current draft|Discard changes and reload)$/ }).count(),
    0,
  );
  await hostSave(f.page);
  await f.page.getByText(busyText, { exact: true }).waitFor({ state: 'detached' });
  await f.page.waitForFunction(() => window.saveBarEvents.at(-1)?.[0] === 'hide');
  assert.equal(f.sent.save, 4);
  assert.equal(f.read().selectedSetup?.product.views[0]?.placements[0]?.name, 'Left chest');
});

test('leaving the page ends the waiting tries', { timeout: 30000 }, async (t) => {
  const f = await busyEditor(t, 'publish', 3);
  await f.openReview();
  const answered = f.page.waitForResponse((response) => response.request().postData()?.includes('"publish"') === true);
  await f.confirm.click();
  await (await answered).finished();
  // Back can restore a left page with its timers; it then says that nothing was published.
  await f.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await f.passWaits(f.error);
  assert.equal(f.sent.publish, 1);
});
