import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { Frame, Locator } from 'playwright';
import { required } from './support/fixtures.mts';
import { editName, fixture, product } from './support/selected-browser.mts';

// Scope: the browser's Back button in the built editor, on its own page and framed by another origin as Shopify Admin
// frames it. Chromium's real session history; not a native Shopify observation.
type Fixture = Awaited<ReturnType<typeof fixture>>;

const measuring = (scope: Frame | Fixture['page']) => scope.locator('.placement-canvas-ruler.is-active');
const measure = (scope: Frame | Fixture['page']) => scope.locator('.placement-canvas-ruler').getByRole('button');
const gone = (locator: Locator) => locator.waitFor({ state: 'detached' });
const entries = (scope: Frame | Fixture['page']) =>
  scope.evaluate(() => (history.state as { insigniaInnerPlaces?: number } | null)?.insigniaInnerPlaces ?? 0);
const waitForEntries = (scope: Frame | Fixture['page'], count: number) =>
  scope.waitForFunction(
    (wanted) =>
      ((history.state as { insigniaInnerPlaces?: number } | null)?.insigniaInnerPlaces ?? 0) === (wanted as number),
    count,
  );

/** The editor, opened from another page that Back then returns to. */
async function openAfterAnotherPage(t: TestContext, viewport = { width: 1280, height: 800 }) {
  const f = await fixture(t);
  await f.page.setViewportSize(viewport);
  await f.page.goto(`${f.base}/live`);
  await f.open();
  return f;
}
async function openFramed(t: TestContext) {
  const f = await fixture(t);
  await f.page.route(`${f.base}/admin/products/111/config*`, async (route) => {
    const response = await route.fetch();
    const { 'content-security-policy': _policy, ...headers } = response.headers();
    await route.fulfill({ response, headers });
  });
  const host = `${f.base.replace('127.0.0.1', 'localhost')}/synthetic-host`;
  await f.page.route(host, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<body style="margin:0"><iframe style="border:0;width:1216px;height:690px"
        src="${f.base}/admin/products/111/config?locale=en&view=front&placement=chest"></iframe>`,
    }),
  );
  await f.page.goto(`${f.base}/live`);
  await f.page.goto(host);
  await f.page.frameLocator('iframe').locator('.placement-canvas-status.is-ready').waitFor({ state: 'attached' });
  return { page: f.page, host, base: f.base, app: required(f.page.frames()[1]) };
}

test('framed by another site, Back closes a step, then a dialog, and only then leaves the editor', {
  timeout: 60_000,
}, async (t) => {
  const { page, app, host, base } = await openFramed(t);
  // The frame's own steps: Playwright's goBack waits for the outer page to navigate.
  const back = () => page.evaluate(() => history.back());
  await measure(app).click();
  await measuring(app).waitFor();
  await waitForEntries(app, 1);
  await back();
  await gone(measuring(app));
  assert.equal(page.url(), host);

  await app.locator('[data-placement-methods]').getByRole('button', { name: 'Manage' }).click();
  const methods = app.locator('s-modal[data-method-dialog]');
  await methods.getByRole('button', { name: 'Cancel', exact: true }).waitFor();
  await waitForEntries(app, 1);
  await back();
  await gone(methods);
  assert.equal(page.url(), host);

  // Closed by its own button, a step leaves no entry behind.
  await measure(app).click();
  await waitForEntries(app, 1);
  await measure(app).click();
  await gone(measuring(app));
  await waitForEntries(app, 0);
  await back();
  await page.waitForURL(`${base}/live`);
});

test('on a phone, Back goes from measuring to the large image, the settings, the list, and then away', {
  timeout: 60_000,
}, async (t) => {
  const f = await openAfterAnotherPage(t, { width: 390, height: 844 });
  await f.page.locator('[data-outline-select-placement-id="chest"]').click();
  await waitForEntries(f.page, 1);
  await measure(f.page).click();
  await measuring(f.page).waitFor();
  await waitForEntries(f.page, 3);
  await f.page.goBack();
  await gone(measuring(f.page));
  assert.equal(await f.page.locator('.placement-workspace.is-expanded').count(), 1);
  await f.page.goBack();
  await gone(f.page.locator('.placement-workspace.is-expanded'));
  assert.equal(await f.page.locator('#placement-properties.is-mobile-active').count(), 1);
  await f.page.goBack();
  await f.page.locator('#placement-outline.is-mobile-active').waitFor();
  // Focus goes to the item that was open, not to the page body.
  await f.page.waitForFunction(
    () => (document.activeElement as HTMLElement | null)?.dataset.outlineSelectPlacementId === 'chest',
    undefined,
    { timeout: 5000 },
  );
  assert.equal(await entries(f.page), 0);
  await f.page.goBack();
  assert.equal(f.page.url(), `${f.base}/live`);
});

test('Back keeps unsaved changes: it closes a dialog, and the browser asks before the page goes', {
  timeout: 60_000,
}, async (t) => {
  const f = await openAfterAnotherPage(t);
  const url = f.page.url();
  const asked: string[] = [];
  f.page.on('dialog', (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await editName(f.page, 'Unsaved name');
  await f.page
    .locator('s-button')
    .filter({ hasText: /^Discard changes$/ })
    .first()
    .evaluate((b: HTMLElement) => b.click());
  const discard = f.page.locator('s-modal').filter({ hasText: 'Discard changes?' }).filter({ hasText: 'last save' });
  await discard.waitFor({ state: 'attached' });
  await waitForEntries(f.page, 1);
  await f.page.goBack();
  await waitForEntries(f.page, 0);
  assert.deepEqual(asked, []);
  await f.page.evaluate(() => history.back());
  const deadline = Date.now() + 5000;
  while (!asked.length && Date.now() < deadline) await f.page.waitForTimeout(50);
  assert.deepEqual(asked, ['beforeunload']);
  assert.equal(f.page.url(), url);
  assert.equal(await f.page.getByRole('textbox', { name: /^Placement name/ }).inputValue(), 'Unsaved name');
});

test('leaving from the "Leave without saving?" dialog leaves, and Back returns to the editor with nothing open', {
  timeout: 60_000,
}, async (t) => {
  const f = await openAfterAnotherPage(t);
  await editName(f.page, 'Unsaved name');
  await f.page.locator('s-link[slot="breadcrumb-actions"]').evaluate((link: HTMLElement) => link.click());
  const leave = f.page.locator('s-modal').filter({ hasText: 'Leave without saving?' });
  await leave.locator('s-button[slot="primary-action"]').waitFor({ state: 'attached' });
  await waitForEntries(f.page, 1);
  await leave.locator('s-button[slot="primary-action"]').evaluate((button: HTMLElement) => button.click());
  await f.page.waitForURL(/\/admin\/products(?:\?|$)/);
  await f.page.goBack();
  await f.page.locator('.placement-editor').waitFor({ state: 'visible' });
  await waitForEntries(f.page, 0);
  assert.equal(await leave.count(), 0);
});

test('when leaving does not happen after all, Back closes what is open again', { timeout: 60_000 }, async (t) => {
  const f = await openAfterAnotherPage(t);
  await editName(f.page, 'Unsaved name');
  await f.page.locator('s-link[slot="breadcrumb-actions"]').evaluate((link: HTMLElement) => link.click());
  const leave = f.page.locator('s-modal').filter({ hasText: 'Leave without saving?' });
  await leave.locator('s-button[slot="primary-action"]').waitFor({ state: 'attached' });
  await waitForEntries(f.page, 1);
  // An empty answer keeps the browser on this page, as a stopped navigation does.
  const refused = Promise.withResolvers<void>();
  await f.page.route(/\/admin\/products(?:\?|$)/, async (route) => {
    await route.fulfill({ status: 204 });
    refused.resolve();
  });
  await leave.locator('s-button[slot="primary-action"]').evaluate((button: HTMLElement) => button.click());
  await refused.promise;
  await gone(leave);
  const url = f.page.url();
  // The dialog's own entry is still there; what opens next takes it over.
  await measure(f.page).click();
  await measuring(f.page).waitFor();
  await waitForEntries(f.page, 1);
  await f.page.evaluate(() => history.back());
  await gone(measuring(f.page));
  await f.page.locator('[data-placement-methods]').getByRole('button', { name: 'Manage' }).click();
  const methods = f.page.locator('s-modal[data-method-dialog]');
  await methods.getByRole('button', { name: 'Cancel', exact: true }).waitFor();
  await waitForEntries(f.page, 1);
  await f.page.evaluate(() => history.back());
  await gone(methods);
  assert.equal(f.page.url(), url);
});

test('leaving while a setup is being copied asks first', { timeout: 60_000 }, async (t) => {
  const f = await openAfterAnotherPage(t);
  const id = 'gid://shopify/Product/222';
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({
      json: {
        products: [
          {
            ...product,
            id,
            title: 'Target',
            configurationSummary: { state: 'not_configured', methods: [], locations: [] },
          },
        ],
        nextCursor: null,
      },
    }),
  );
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  await f.page.route('**/api/admin/products/222/config', async (route) => {
    if (route.request().method() !== 'GET') {
      writing.resolve();
      await release.promise;
      return route.abort().catch(() => {});
    }
    return route.fulfill({ json: { product: { ...product, id, title: 'Target' }, config: null } });
  });
  await f.page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: 'Copy setup to products' })
    .evaluate((button: HTMLElement) => button.click());
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const target = dialog.locator('s-checkbox[name="targetProducts"]').first();
  await target.waitFor({ state: 'attached' });
  await target.evaluate((checkbox: HTMLElementTagNameMap['s-checkbox']) => {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const next = dialog.locator('s-button[slot="primary-action"]').getByRole('button');
  await next.click();
  await dialog.locator('.placement-setup-copy__review').waitFor();
  await next.click();
  await writing.promise;
  await f.page.evaluate(() => history.back());
  await f.page.waitForTimeout(300);
  assert.equal(await dialog.count(), 1, 'Back does not close a running copy');
  const asked = f.page.waitForEvent('dialog', { timeout: 5000 });
  await f.page.evaluate(() => setTimeout(() => location.assign('/live')));
  const question = await asked;
  assert.equal(question.type(), 'beforeunload');
  await question.dismiss();
  assert.equal(await dialog.count(), 1);
});
