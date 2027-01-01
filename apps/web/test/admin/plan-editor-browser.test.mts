import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Page, Route } from 'playwright';
import { type PlanStore, planStore } from './support/plan-store.mts';
import { draft, editName, fixture, selectedConfigView, setup, storedIntent } from './support/selected-browser.mts';
import { until, usageReports } from './support/usage-reports.mts';

// #1332: the editor of a product that a plan with a limit leaves out, or that finds no free place when it is published.
const reached = 'Product limit reached';
const used = (places: number) =>
  `${places} of ${places} customizable products used. Upgrade your plan to publish more.`;
const outside = 'This product is unavailable to customers. Upgrade your plan to make it available.';
const live = 'This product is now included in your plan and available to customers.';
const ready = 'This product is now included in your plan. You can publish it.';

/** Product 111 as the store's plan sees it. `knows`: the read of the product says so when the plan is full.
 * `version`: '0' for a setup that is complete in the editor and was never saved. */
async function open(
  t: TestContext,
  store: Omit<PlanStore, 'published'> & { published?: number },
  { knows = true, version = '1' } = {},
) {
  const f = await fixture(t, { shopifyModal: true, billing: {}, usage: true });
  const reports = await usageReports(f.page);
  const state = await planStore(f.page, { published: 5, ...store });
  const server = { publishes: 0 };
  const included = () =>
    state.chosen?.includes('111') ?? state.products.slice(0, store.places).some(({ id }) => id === '111');
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const request = route.request();
    if (request.method() !== 'GET') {
      if (request.method() === 'POST' && request.postDataJSON()?.action === 'publish') server.publishes++;
      if (version === '0' && request.postDataJSON()?.action === 'save') {
        version = '1';
        return route.fulfill({ json: { kind: 'saved', draftVersion: version } });
      }
      return route.fallback();
    }
    if (!knows) return route.fallback();
    const published = store.editor === 'published';
    const view = selectedConfigView(
      structuredClone(draft),
      version,
      true,
      published ? 'ACTIVE' : 'DRAFT',
      published ? setup : null,
    );
    if (view.config && !included() && (state.chosen?.length ?? store.places) >= (state.store.places ?? store.places))
      view.config.publishEligibility = {
        allowed: false,
        reason: 'Every product in your plan is in use.',
        code: 'FREE_PRODUCT_TAKEN',
      };
    return route.fulfill({ json: view });
  });
  await f.open();
  return { f, page: f.page, state, server, refusals: () => reports.named('publish_refused') };
}
const notice = (page: Page) => page.locator('[data-plan-place]');
const row = (page: Page, title: string) => page.locator('.choose-products__row').filter({ hasText: title });
const count = (page: Page) => page.locator('.choose-products__count');
const save = (page: Page) =>
  page
    .locator('s-modal')
    .filter({ has: page.locator('.choose-products') })
    .getByRole('button', { name: 'Save', exact: true });
const openReview = (page: Page) =>
  page
    .locator('s-button[slot="primary-action"]')
    .filter({ hasText: /^Publish$/ })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
const focusedText = (page: Page, text: string) =>
  page.waitForFunction((value) => document.activeElement?.textContent?.includes(value) ?? false, text);
async function settled(page: Page, state: { billingReads: number }) {
  while (!state.billingReads) await page.waitForTimeout(50);
  await page.waitForTimeout(400);
}

test('a published product the plan leaves out says so, and Products is where the owner makes room for it', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, {
    places: 3,
    plan: 'current',
    editor: 'published',
    chosen: ['1001', '1002', '1003'],
  });
  await notice(page).getByText(outside, { exact: true }).waitFor();
  assert.equal(await notice(page).getAttribute('heading'), reached);
  assert.deepEqual(await notice(page).locator('s-button').allInnerTexts(), ['Upgrade plan']);
  // The choice was made, so Products has no message anymore; selecting a product still offers the window.
  await page.goto(new URL('/admin/products', page.url()).href);
  await page.getByRole('checkbox', { name: 'Select Synthetic selected hoodie', exact: true }).check();
  assert.equal(await page.locator('[data-plan-products]').count(), 0);
  await page
    .locator('.resource-selection-desktop')
    .getByRole('button', { name: 'Choose products', exact: true })
    .click();
  await row(page, 'Synthetic selected hoodie').getByRole('checkbox').click();
  assert.equal(await count(page).innerText(), '4 of 3 selected\nLimit exceeded. Deselect 1 product.');
  await row(page, 'Enamel mug').getByRole('checkbox').click();
  await save(page).click();
  await page.locator('.choose-products').waitFor({ state: 'detached' });
  assert.deepEqual(state.chosen, ['1001', '1003', '111']);
});

test('a published product that is left out while a place is free can be chosen by the store owner', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, {
    places: 3,
    plan: 'current',
    editor: 'published',
    chosen: ['1001', '1002'],
  });
  await notice(page).getByText('Choose this product to make it available.', { exact: true }).waitFor();
  assert.equal(await notice(page).getAttribute('heading'), 'Unavailable to customers');
  assert.deepEqual(await notice(page).locator('s-button').allInnerTexts(), ['Choose products']);
  state.store.staff = true;
  await page.reload();
  await notice(page).getByText('Only the store owner can choose products.', { exact: true }).waitFor();
  assert.equal(await notice(page).locator('s-button').count(), 0);
  state.store.staff = false;
  await page.reload();
  await notice(page).getByRole('button', { name: 'Choose products', exact: true }).click();
  await row(page, 'Synthetic selected hoodie').waitFor();
  assert.equal(await count(page).innerText(), '3 of 3 selected');
  await save(page).click();
  await focusedText(page, live);
  assert.deepEqual(state.chosen, ['1001', '1002', '111']);
});

test('a product that keeps its place shows nothing, now or when a smaller plan is coming', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, { places: 1, plan: 'current', editor: 'published', chosen: ['111'] });
  await settled(page, state);
  assert.equal(await notice(page).count(), 0);
  // Checkout follows the current plan until the smaller one starts.
  Object.assign(state.store, { plan: 'coming' });
  state.chosen = ['1001'];
  state.billingReads = 0;
  await page.reload();
  await settled(page, state);
  assert.equal(await notice(page).count(), 0);
});

test('staff who try to publish on a full plan can only upgrade', { timeout: 30000 }, async (t) => {
  const { page, state } = await open(t, { places: 3, plan: 'current', editor: 'draft', staff: true });
  await settled(page, state);
  await openReview(page);
  await page.locator('[data-plan-full]').getByText(used(3), { exact: true }).waitFor();
  assert.deepEqual(await page.locator('[data-plan-full] s-button').allInnerTexts(), ['Upgrade plan']);
});

test('a choice made elsewhere replaces the notice when the editor is read again', { timeout: 30000 }, async (t) => {
  const { page, state } = await open(t, { places: 1, plan: 'current', editor: 'published', chosen: ['1001'] });
  await notice(page).waitFor();
  const back = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  state.chosen = ['111'];
  await back();
  await notice(page).waitFor({ state: 'detached' });
  state.chosen = ['1001'];
  await back();
  await notice(page).waitFor();
});

test('what another tab saved does not replace the product behind the open window', { timeout: 45000 }, async (t) => {
  const { page } = await open(t, { places: 1, plan: 'current', editor: 'published', chosen: ['1001'] });
  await openReview(page);
  await page.locator('[data-plan-full]').getByRole('button', { name: 'Choose products', exact: true }).click();
  await row(page, 'Synthetic selected hoodie').waitFor();
  const newer = structuredClone(draft);
  const placement = newer.selectedSetup?.product.views[0]?.placements[0];
  assert.ok(placement);
  placement.name = 'Other tab';
  await page.route('**/api/admin/products/111/config', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: selectedConfigView(newer, '2', true, 'ACTIVE', setup) })
      : route.fallback(),
  );
  const look = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const warning = page.locator('s-banner').filter({ hasText: 'This draft was saved elsewhere' });
  const name = page.getByRole('textbox', { name: /^Placement name/, includeHidden: true });
  await look();
  await warning.waitFor();
  assert.notEqual(await name.inputValue(), 'Other tab');
  await page.keyboard.press('Escape');
  await page.locator('.choose-products').waitFor({ state: 'detached' });
  await look();
  await warning.waitFor({ state: 'detached' });
  assert.equal(await name.inputValue(), 'Other tab');
});

test('a full plan is said in the publish dialog, which leads to the window with this product in it', {
  timeout: 40000,
}, async (t) => {
  const { page, state, server, refusals } = await open(t, { places: 3, plan: 'current', editor: 'draft' });
  await settled(page, state);
  assert.equal(await notice(page).count(), 0, 'nothing before the merchant publishes');
  assert.deepEqual(refusals(), []);
  await openReview(page);
  const review = page.locator('s-modal').filter({ has: page.locator('[data-plan-full]') });
  await review.getByText(used(3), { exact: true }).waitFor();
  assert.equal(await page.locator('[data-plan-full]').getAttribute('heading'), reached);
  assert.deepEqual(await page.locator('[data-plan-full] s-button').allInnerTexts(), [
    'Upgrade plan',
    'Choose products',
  ]);
  assert.equal(await review.getByRole('button', { name: 'Publish', exact: true, disabled: true }).count(), 1);
  await until(() => refusals().length > 0);
  assert.deepEqual(refusals(), [{ code: 'FREE_PRODUCT_TAKEN' }]);
  await review.getByRole('button', { name: 'Choose products', exact: true }).click();
  await row(page, 'Synthetic selected hoodie').waitFor();
  assert.equal(await page.locator('[data-plan-full]').count(), 0, 'one window at a time');
  assert.equal(await page.locator('[data-tab="all"]').innerText(), 'All 6');
  await row(page, 'Canvas tote bag').getByRole('checkbox').click();
  await save(page).click();
  await focusedText(page, ready);
  assert.deepEqual(state.chosen, ['111', '1001', '1002']);
  assert.equal(server.publishes, 0, 'choosing publishes nothing');
  // The same button now publishes, starting with a save.
  const published = page.waitForRequest((request) => request.method() === 'PUT');
  await openReview(page);
  await published;
  assert.equal(await page.locator('[data-plan-full]').count(), 0);
});

test('a published product that is left out can also be chosen when it is published again', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, {
    places: 1,
    plan: 'current',
    editor: 'published',
    chosen: ['1001'],
  });
  await notice(page).waitFor();
  await openReview(page);
  await page.locator('[data-plan-full]').getByRole('button', { name: 'Choose products', exact: true }).click();
  await row(page, 'Club hoodie').getByRole('checkbox').click();
  await save(page).click();
  await focusedText(page, live);
  assert.deepEqual(state.chosen, ['111']);
  await notice(page).waitFor({ state: 'detached' });
});

test('a new product is saved before it can be chosen for a full plan', { timeout: 40000 }, async (t) => {
  const { page, state } = await open(t, { places: 3, plan: 'current', editor: 'draft' }, { version: '0' });
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/products/111/config') && request.method() !== 'GET')
      requests.push(request.postDataJSON()?.action);
    if (request.url().includes('/included-products')) requests.push('window');
  });
  await settled(page, state);
  await openReview(page);
  await page.locator('[data-plan-full]').getByRole('button', { name: 'Choose products', exact: true }).click();
  await row(page, 'Synthetic selected hoodie').waitFor();
  assert.deepEqual(requests.filter((name) => name !== 'prepare').slice(0, 2), ['save', 'window']);
  await row(page, 'Canvas tote bag').getByRole('checkbox').click();
  await save(page).click();
  await focusedText(page, ready);
  assert.deepEqual(state.chosen, ['111', '1001', '1002']);
});

test('a publish refused because the plan is full says so, and the next publish review offers to choose, also when it cannot be reconciled', {
  timeout: 40000,
}, async (t) => {
  // The plan filled up after the page was read, so only the publish itself finds out.
  const { f, page, state, refusals } = await open(
    t,
    { published: 3, places: 4, plan: 'current', editor: 'draft' },
    { knows: false },
  );
  await settled(page, state);
  await f.page.route('**/api/admin/products/111/config', (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const { action } = route.request().postDataJSON();
    if (action === 'publish')
      return route.fulfill({
        status: 422,
        json: { kind: 'invalid', code: 'FREE_PRODUCT_TAKEN', noEffect: true, message: 'Full.' },
      });
    if (action === 'reconcile') return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    return route.fallback();
  });
  state.chosen = ['1001', '1002', '1003', '1004'];
  await editName(page, 'Refused, then chosen');
  await openReview(page);
  const review = page.locator('s-modal').filter({ hasText: 'Publish customization?' });
  await notice(page).getByText(used(4), { exact: true }).waitFor();
  assert.equal(await notice(page).getAttribute('heading'), reached);
  assert.deepEqual(await notice(page).locator('s-button').allInnerTexts(), ['Upgrade plan']);
  await review.waitFor({ state: 'hidden' });
  assert.equal(await notice(page).getAttribute('tone'), 'critical');
  assert.equal(await page.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
  assert.equal(await storedIntent(page), null);
  await openReview(page);
  await page.locator('[data-plan-full]').getByRole('button', { name: 'Choose products', exact: true }).click();
  await row(page, 'Synthetic selected hoodie').waitFor();
  assert.deepEqual(refusals(), [], 'the server counted this one');
});

test('a plan that turns out to be full after the save counts once, also when the publish review opens again', {
  timeout: 40000,
}, async (t) => {
  const { page, state, server, refusals } = await open(
    t,
    { published: 3, places: 4, plan: 'current', editor: 'draft' },
    { knows: false },
  );
  await settled(page, state);
  let saved: typeof draft | undefined;
  await page.route('**/api/admin/products/111/config', (route: Route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      if (!saved) return route.fallback();
      const view = selectedConfigView(saved, '2');
      if (view.config) view.config.publishEligibility = { allowed: false, reason: 'Full.', code: 'FREE_PRODUCT_TAKEN' };
      return route.fulfill({ json: view });
    }
    const body = request.postDataJSON();
    if (body.action !== 'save') return route.fallback();
    saved = body.draft;
    return route.fulfill({ json: { kind: 'saved', draftVersion: '2' } });
  });
  state.chosen = ['1001', '1002', '1003', '1004'];
  await editName(page, 'Full after the save');
  await openReview(page);
  await notice(page).getByText(used(4), { exact: true }).waitFor();
  await until(() => refusals().length > 0);
  await openReview(page);
  await page.locator('[data-plan-full]').waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual(refusals(), [{ code: 'FREE_PRODUCT_TAKEN' }]);
  assert.equal(server.publishes, 0, 'the server had nothing to count');
});

test('customization taken off a product frees its place, without reading the page again (#1357)', {
  timeout: 45000,
}, async (t) => {
  const { page, state } = await open(t, {
    places: 3,
    plan: 'current',
    editor: 'published',
    chosen: ['111', '1001', '1002'],
  });
  await settled(page, state);
  let off = false;
  const answer = Promise.withResolvers<void>();
  await page.route('**/api/admin/products/111/config', async (route: Route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().action === 'take-off') {
      await answer.promise;
      off = true;
      state.chosen = ['1001', '1002'];
      return route.fulfill({ json: { kind: 'accepted', state: 'ACTIVE', revisionId: 'revision-off' } });
    }
    if (request.method() !== 'GET' || !off) return route.fallback();
    const view = selectedConfigView(structuredClone(draft), '1', true, 'DRAFT', null);
    if (view.config && state.chosen?.length === 3)
      view.config.publishEligibility = { allowed: false, reason: 'Full.', code: 'FREE_PRODUCT_TAKEN' };
    return route.fulfill({ json: view });
  });
  const reads = state.billingReads;
  await page
    .locator('#placement-page-actions s-button')
    .filter({ hasText: /^Take off customization$/ })
    .evaluate((button: HTMLElement) => button.click());
  const dialog = page.locator('s-modal').filter({ hasText: 'Take off customization?' });
  assert.equal(await dialog.getByText('product limit', { exact: false }).count(), 0);
  await dialog.locator('s-button[slot="primary-action"]').evaluate((button: HTMLElement) => button.click());
  await page.getByText(/^Taking customization off\./).waitFor();
  assert.equal(state.billingReads, reads, 'nothing is free while it runs');
  answer.resolve();
  await page.getByText('Customization is off. Customers can buy this product normally.', { exact: true }).waitFor();
  while (state.billingReads === reads) await page.waitForTimeout(50);
  // Another product took the place meanwhile: this one needs a place like any other.
  state.chosen = ['1001', '1002', '1003'];
  const known = state.billingReads;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  while (state.billingReads === known) await page.waitForTimeout(50);
  await page.waitForTimeout(200);
  await openReview(page);
  await page.locator('[data-plan-full]').getByText(used(3), { exact: true }).waitFor();
});

test('a product can be published in an open tab as soon as another one frees its place (#1357)', {
  timeout: 40000,
}, async (t) => {
  const { page, state } = await open(t, {
    places: 3,
    plan: 'current',
    editor: 'draft',
    chosen: ['1001', '1002', '1003'],
  });
  await settled(page, state);
  await openReview(page);
  const full = page.locator('[data-plan-full]');
  await full.getByText(used(3), { exact: true }).waitFor();
  state.chosen = ['1001', '1003'];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await full.waitFor({ state: 'detached' });
  await page
    .locator('s-modal')
    .filter({ hasText: 'Publish customization?' })
    .getByRole('button', { name: 'Publish', exact: true, disabled: false })
    .waitFor();
});

test('an upgrade in another tab ends the refusal of a full plan', { timeout: 40000 }, async (t) => {
  const { page, state } = await open(
    t,
    {
      published: 3,
      places: 4,
      plan: 'current',
      editor: 'draft',
      chosen: ['1001'],
    },
    { version: '0' },
  );
  await settled(page, state);
  await page.route('**/api/admin/products/111/config', (route: Route) =>
    route.request().method() === 'POST' && route.request().postDataJSON().action === 'publish'
      ? route.fulfill({
          status: 422,
          json: { kind: 'invalid', code: 'FREE_PRODUCT_TAKEN', noEffect: true, message: 'Full.' },
        })
      : route.fallback(),
  );
  state.chosen = ['1001', '1002', '1003', '1004'];
  await openReview(page);
  await notice(page).getByText(used(4), { exact: true }).waitFor();
  Object.assign(state.store, { places: 25 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await notice(page).waitFor({ state: 'detached' });
});
