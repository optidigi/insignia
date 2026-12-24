import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Page } from 'playwright';
import { assertAccessible } from './support/accessibility.mts';
import { type PlanStore, planStore } from './support/plan-store.mts';
import { fixture } from './support/selected-browser.mts';

// #1332: which products stay for sale on a plan with a limit. Built pages with real Polaris and a synthetic store.
async function open(
  t: TestContext,
  store: PlanStore,
  { path = '/admin/products', locale = 'en', width = 1100, height = 760 } = {},
) {
  const f = await fixture(t, { billing: {} });
  await f.page.setViewportSize({ width, height });
  const state = await planStore(f.page, store);
  await f.page.goto(`${f.base}${path}?locale=${locale}`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  return { page: f.page, state };
}
const message = (page: Page) => page.locator('[data-plan-products]');
const chooser = (page: Page) => page.locator('s-modal').filter({ has: page.locator('.choose-products') });
const rows = (page: Page) => page.locator('.choose-products__row');
const row = (page: Page, title: string) =>
  rows(page).filter({ has: page.locator('.choose-products__name', { hasText: new RegExp(`^${title}$`) }) });
const count = (page: Page) => page.locator('.choose-products__count');
const tab = (page: Page, name: 'all' | 'selected') => page.locator(`[data-tab="${name}"]`);
const search = (page: Page) => page.locator('.choose-products').getByRole('searchbox');
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true });
const badge = (page: Page, title: string) =>
  page.locator('#admin-route-content tbody tr').filter({ hasText: title }).locator('s-badge').first();
async function openChooser(page: Page) {
  await message(page).getByRole('button', { name: 'Choose products', exact: true }).click();
  await rows(page).first().waitFor();
}
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test('before a smaller plan starts, Products says what stops and when, and the owner keeps the best sellers or others', {
  timeout: 40000,
}, async (t) => {
  // In Los Angeles this plan starts on 14 January, in Europe on the 15th: the store's own day counts.
  const { page, state } = await open(t, {
    published: 60,
    places: 3,
    plan: 'coming',
    startsAt: '2027-01-15T02:00:00.000Z',
    timeZone: 'America/Los_Angeles',
  });
  await message(page).waitFor();
  assert.equal(await message(page).getAttribute('heading'), 'From January 14, customers can’t buy 57 of your products');
  await message(page)
    .getByText('Your new plan includes 3 customizable products. We selected your best sellers. You can change them.')
    .waitFor();
  assert.equal(await message(page).locator('s-button', { hasText: 'See plans' }).count(), 1);
  assert.equal((await badge(page, 'Club hoodie').textContent())?.trim(), 'Stays for sale');
  assert.equal((await badge(page, 'Classic cap').textContent())?.trim(), 'For sale until January 14');
  await assertAccessible(page);

  await openChooser(page);
  assert.equal(await chooser(page).getAttribute('heading'), 'Which products do you want to keep selling?');
  assert.deepEqual(await page.locator('[data-tab]').allInnerTexts(), ['All 60', 'Selected 3']);
  assert.equal(await count(page).innerText(), '3 of 3 selected');
  assert.match(await row(page, 'Club hoodie').innerText(), /148 orders/);
  // One too many: Save waits, and the count says what to do.
  await row(page, 'Classic cap').getByRole('checkbox').click();
  assert.equal(await count(page).innerText(), '4 of 3 selected\nDeselect 1 to save.');
  await save(page).and(page.locator(':disabled, [disabled]')).waitFor();
  await assertAccessible(page);
  await row(page, 'Enamel mug').getByRole('checkbox').click();
  assert.equal(await count(page).innerText(), '3 of 3 selected');
  await save(page).click();
  await chooser(page).waitFor({ state: 'detached' });
  assert.deepEqual(state.saves, [{ places: 3, productIds: ['1001', '1003', '1004'], version: 'none' }]);
  // The message stays until the plan starts, but nobody selected for the owner anymore.
  await message(page).getByText('We selected your best sellers', { exact: false }).waitFor({ state: 'detached' });
  await message(page).getByText('Your new plan includes 3 customizable products.', { exact: true }).waitFor();
  await badge(page, 'Classic cap').and(page.getByText('Stays for sale')).waitFor();
  assert.equal((await badge(page, 'Enamel mug').textContent())?.trim(), 'For sale until January 14');
});

test('once the plan is in force the message has no date, and saving the best sellers as they are ends it', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, { published: 4, places: 3, plan: 'current' });
  await message(page).waitFor();
  assert.equal(await message(page).getAttribute('heading'), 'Customers can’t buy 1 of your products');
  await message(page).getByText('Your plan includes 3 customizable products.', { exact: false }).waitFor();
  assert.equal((await badge(page, 'Club hoodie').textContent())?.trim(), 'Published');
  assert.equal((await badge(page, 'Classic cap').textContent())?.trim(), 'Not for sale');
  await openChooser(page);
  await save(page).click();
  await message(page).waitFor({ state: 'detached' });
  assert.deepEqual(state.saves[0]?.productIds, ['1001', '1002', '1003']);
  assert.equal((await badge(page, 'Classic cap').textContent())?.trim(), 'Not for sale', 'the badge still says it');
  // The same window later, from a selected product.
  await page.getByRole('checkbox', { name: 'Select Classic cap', exact: true }).check();
  await page
    .locator('.resource-selection-desktop')
    .getByRole('button', { name: 'Choose products', exact: true })
    .click();
  await rows(page).first().waitFor();
  assert.equal(await count(page).innerText(), '3 of 3 selected');
});

test('without a plan the message offers a plan, and nothing is for sale', { timeout: 30000 }, async (t) => {
  const { page } = await open(t, { published: 60, places: 3, plan: 'none' });
  await message(page).waitFor();
  assert.equal(await message(page).getAttribute('heading'), 'Customers can’t buy your 60 customizable products');
  await message(page).getByText('You have no Insignia plan. Your setup is kept.', { exact: true }).waitFor();
  assert.deepEqual(await message(page).locator('s-button').allInnerTexts(), ['Choose a plan']);
  assert.equal((await badge(page, 'Club hoodie').textContent())?.trim(), 'Not for sale');
});

test('nothing is said when every product fits, or when Shopify did not answer', { timeout: 40000 }, async (t) => {
  const { page, state } = await open(t, { published: 3, places: 3, plan: 'coming' });
  await badge(page, 'Club hoodie').waitFor();
  while (!state.billingReads) await page.waitForTimeout(50);
  await page.waitForTimeout(300);
  assert.equal(await message(page).count(), 0);
  await page.route('**/api/admin/billing', (route) =>
    route.fulfill({ json: { status: 'unavailable', newActionsAllowed: false } }),
  );
  await page.reload();
  await badge(page, 'Club hoodie').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await message(page).count(), 0);
  assert.equal((await badge(page, 'Club hoodie').textContent())?.trim(), 'Published');
  assert.equal(await page.getByText('Not for sale', { exact: true }).count(), 0);
});

test('staff read that only the store owner can choose, without a button that does nothing', {
  timeout: 30000,
}, async (t) => {
  const { page } = await open(t, { published: 60, places: 1, plan: 'coming', staff: true });
  await message(page)
    .getByText(
      'Your new plan includes 1 customizable product. We selected your best seller. Only the store owner can change it.',
    )
    .waitFor();
  assert.deepEqual(await message(page).locator('s-button').allInnerTexts(), ['See plans']);
  await page.getByRole('checkbox', { name: 'Select Classic cap', exact: true }).check();
  await page.getByText('1 selected', { exact: true }).waitFor();
  assert.equal(await page.getByText('Choose products', { exact: true }).count(), 0);
});

test('Home shows the same message and opens the same window', { timeout: 30000 }, async (t) => {
  const { page, state } = await open(t, { published: 60, places: 3, plan: 'coming' }, { path: '/admin' });
  await message(page).waitFor();
  assert.equal(await message(page).count(), 1);
  await openChooser(page);
  await row(page, 'Canvas tote bag').getByRole('checkbox').click();
  await save(page).click();
  await chooser(page).waitFor({ state: 'detached' });
  assert.deepEqual(state.saves[0]?.productIds, ['1001', '1002']);
  await message(page).getByText('We selected your best sellers', { exact: false }).waitFor({ state: 'detached' });
});

test('800 products: search covers all of them, 50 at a time, and keeps the selection', {
  timeout: 60000,
}, async (t) => {
  const { page, state } = await open(t, { published: 800, places: 25, plan: 'coming' });
  await openChooser(page);
  assert.equal(await rows(page).count(), 50);
  assert.equal(await count(page).innerText(), '25 of 25 selected');
  const more = page.getByRole('button', { name: 'Show more', exact: true });
  await more.click();
  await rows(page).nth(99).waitFor();
  assert.equal(await rows(page).count(), 100);
  // The keyboard goes on at the first new product.
  await rows(page).nth(50).locator('s-checkbox:focus').waitFor({ state: 'attached' });

  await search(page).fill('team shirt 799');
  await row(page, 'Team shirt 799').waitFor();
  assert.equal(await rows(page).count(), 1);
  assert.equal(await tab(page, 'all').innerText(), 'All', 'a search has no total');
  await row(page, 'Team shirt 799').getByRole('checkbox').click();
  assert.equal(await count(page).innerText(), '26 of 25 selected\nDeselect 1 to save.');
  await search(page).fill('no such product');
  await page.getByText('No products found', { exact: false }).waitFor();
  await search(page).fill('');
  await rows(page).nth(49).waitFor();
  assert.equal(await tab(page, 'all').innerText(), 'All 800');

  // The Selected tab lists what was found anywhere; a product deselected there stays to be selected again.
  await tab(page, 'selected').click();
  assert.equal(await rows(page).count(), 26);
  await row(page, 'Team shirt 799').waitFor();
  await row(page, 'Club hoodie').getByRole('checkbox').click();
  assert.equal(await tab(page, 'selected').innerText(), 'Selected 25');
  assert.equal(await rows(page).count(), 26);
  await save(page).click();
  await chooser(page).waitFor({ state: 'detached' });
  const saved = state.saves[0]?.productIds ?? [];
  assert.equal(saved.length, 25);
  assert.ok(saved.includes('1799') && !saved.includes('1001'));
});

test('the keyboard chooses: search, tabs, a product, Save, and back to the button that opened it', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, { published: 60, places: 3, plan: 'coming' });
  const opener = message(page).getByRole('button', { name: 'Choose products', exact: true });
  await opener.focus();
  await page.keyboard.press('Enter');
  await rows(page).first().waitFor();
  const dialog = page.getByRole('dialog', { name: 'Which products do you want to keep selling?', exact: true });
  const focused = page.locator(':focus-within');
  await dialog.and(focused).waitFor();
  await search(page).focus();
  await page.keyboard.press('Tab');
  await tab(page, 'all').and(focused).waitFor({ state: 'attached' });
  await page.keyboard.press('Tab');
  await tab(page, 'selected').and(focused).waitFor({ state: 'attached' });
  await page.keyboard.press('Enter');
  await tab(page, 'selected').getByRole('button', { pressed: true }).waitFor();
  assert.equal(await rows(page).count(), 3);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await tab(page, 'all').getByRole('button', { pressed: true }).waitFor();
  assert.equal(await rows(page).count(), 50);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await row(page, 'Club hoodie').locator('s-checkbox').and(focused).waitFor({ state: 'attached' });
  await page.keyboard.press('Space');
  assert.equal(await count(page).innerText(), '2 of 3 selected');
  await save(page).focus();
  await page.keyboard.press('Enter');
  await chooser(page).waitFor({ state: 'detached' });
  assert.deepEqual(state.saves[0]?.productIds, ['1002', '1003']);
  await opener.and(focused).waitFor();
  // Escape saves nothing.
  await page.keyboard.press('Enter');
  await rows(page).first().waitFor();
  await page.keyboard.press('Escape');
  await chooser(page).waitFor({ state: 'detached' });
  assert.equal(state.saves.length, 1);
});

test('a choice saved in another tab is shown, not overwritten; a failed save keeps the selection', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, { published: 60, places: 3, plan: 'coming' });
  await openChooser(page);
  state.refuse = { status: 503, json: { error: 'Unavailable' } };
  await row(page, 'Club hoodie').getByRole('checkbox').click();
  await save(page).click();
  await page.getByText('Your selection could not be saved. Try again.', { exact: true }).waitFor();
  assert.equal(await count(page).innerText(), '2 of 3 selected');
  // Another tab chose the cap and the T-shirt while this window was open.
  state.chosen = ['1004', '1005'];
  await save(page).click();
  await page
    .getByText('The selection was changed in the meantime. Check it and save again.', { exact: true })
    .waitFor();
  assert.deepEqual(state.chosen, ['1004', '1005']);
  assert.equal(await count(page).innerText(), '2 of 3 selected');
  await tab(page, 'selected').click();
  assert.deepEqual(await page.locator('.choose-products__name').allInnerTexts(), ['Classic cap', 'Organic T-shirt']);
  await save(page).click();
  await chooser(page).waitFor({ state: 'detached' });
  assert.deepEqual(state.chosen, ['1004', '1005']);
});

test('the plan changes while the window is open: it goes on with the new number, and closes when everything fits', {
  timeout: 40000,
}, async (t) => {
  for (const path of ['/admin/products', '/admin']) {
    const { page, state } = await open(t, { published: 60, places: 3, plan: 'coming' }, { path });
    await openChooser(page);
    await row(page, 'Club hoodie').getByRole('checkbox').click();
    // The merchant picked another plan in Shopify meanwhile; the server refuses a choice for the old number.
    state.store.places = 5;
    state.refuse = { status: 409, json: { error: 'Changed' } };
    await save(page).click();
    await count(page).getByText('5 of 5 selected', { exact: true }).waitFor();
    await page
      .getByText('The selection was changed in the meantime. Check it and save again.', { exact: true })
      .waitFor();
    await row(page, 'Club hoodie').getByRole('checkbox').click();
    // Then one without a limit: there is nothing left to choose or to say.
    state.store.places = 100;
    state.refuse = { status: 409, json: { error: 'Changed' } };
    await save(page).click();
    await chooser(page).waitFor({ state: 'detached' });
    await message(page).waitFor({ state: 'detached' });
    assert.deepEqual(
      state.saves.map(({ places }) => places),
      [3, 5],
    );
  }
});

test('what is typed in the search while the list loads is kept and searched', { timeout: 30000 }, async (t) => {
  const { page } = await open(t, { published: 60, places: 3, plan: 'coming' });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/admin/included-products*', async (route) => {
    await held;
    return route.fallback();
  });
  await message(page).getByRole('button', { name: 'Choose products', exact: true }).click();
  await search(page).fill('mug');
  release();
  await row(page, 'Enamel mug').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.choose-products__row').length === 1);
  assert.equal(await search(page).inputValue(), 'mug');
  assert.equal(await count(page).innerText(), '3 of 3 selected');
});

test('a list that could not be read can be read again', { timeout: 30000 }, async (t) => {
  const { page } = await open(t, { published: 60, places: 3, plan: 'coming' });
  let failing = true;
  await page.route('**/api/admin/included-products*', (route) =>
    failing ? route.fulfill({ status: 503, json: { error: 'Unavailable' } }) : route.fallback(),
  );
  await message(page).getByRole('button', { name: 'Choose products', exact: true }).click();
  const retry = chooser(page).getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  await save(page).and(page.locator(':disabled, [disabled]')).waitFor();
  failing = false;
  await retry.click();
  await rows(page).first().waitFor();
  assert.equal(await count(page).innerText(), '3 of 3 selected');
});

for (const [locale, choose, heading] of [
  ['nl', 'Producten kiezen', /14 januari/],
  ['de', 'Produkte auswählen', /14\. Januar/],
  ['fr', 'Choisir les produits', /14 janvier/],
  ['es', 'Elegir productos', /14 de enero/],
  ['it', 'Scegli i prodotti', /14 gennaio/],
] as const)
  test(`${locale}: the message and the window are translated and fit a 320 px phone`, { timeout: 40000 }, async (t) => {
    const { page } = await open(t, { published: 800, places: 25, plan: 'coming' }, { locale, width: 320, height: 640 });
    await message(page).waitFor();
    assert.match((await message(page).getAttribute('heading')) ?? '', heading);
    assert.ok(await fits(page), 'the message fits');
    await message(page).getByRole('button', { name: choose, exact: true }).click();
    await rows(page).first().waitFor();
    await rows(page).nth(30).getByRole('checkbox').click();
    const size = await page.locator('.choose-products').evaluate((element) => {
      const wide = [element, ...element.querySelectorAll('*')].filter(
        (child) => child.scrollWidth > child.clientWidth + 1 && getComputedStyle(child).display !== 'inline',
      );
      return wide.map((child) => `${child.tagName}.${child.className}`);
    });
    assert.deepEqual(size, [], 'nothing in the window is cut off sideways');
    assert.ok(await fits(page), 'the window fits');
    assert.match(await count(page).innerText(), /26.*25/);
    // What to do before saving is readable without scrolling: nothing covers its last line.
    assert.ok(
      await count(page).evaluate((element) => {
        const { left, bottom } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(left + 5, bottom - 3));
      }),
      'the hint under the list is in view',
    );
  });
