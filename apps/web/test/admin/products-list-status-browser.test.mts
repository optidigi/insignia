import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, product } from './support/selected-browser.mts';

// Built Products list with real Polaris (pre-resubmission testing, T2-3, T3b-3 and T4-6).
const free = {
  status: 'active',
  observedAt: '2026-12-20T10:00:00.000Z',
  trialEndsAt: null,
  currentCycle: null,
  scheduledCancellation: false,
  pendingChange: false,
  newActionsAllowed: true,
  plan: { name: 'Insignia Free', monthlyAmount: '0.00' },
  freeProductId: '300',
  freeProductDeleted: false,
  standardPrice: null,
  recurringPrice: null,
  developmentTerms: false,
  managementUrl: null,
};
const published = { state: 'published', methods: ['Embroidery', 'Screen printing'], locations: ['Left chest'] };

test('the Products list marks the Free product and products shoppers cannot see in Shopify, and fits a phone', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  await f.page.route('**/api/admin/billing', (route) => route.fulfill({ json: free }));
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({
      json: {
        products: [
          {
            ...product,
            id: 'gid://shopify/Product/300',
            title: 'Heavyweight organic cotton hooded sweatshirt with a long name',
            configurationSummary: published,
          },
          {
            ...product,
            id: 'gid://shopify/Product/301',
            title: 'Draft polo',
            status: 'DRAFT',
            configurationSummary: published,
          },
          { ...product, id: 'gid://shopify/Product/302', title: 'Old cap', status: 'ARCHIVED' },
        ],
        nextCursor: null,
      },
    }),
  );
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const row = (title: string) => f.page.locator('#admin-route-content tbody tr').filter({ hasText: title });
  await row('Draft polo').waitFor();
  assert.equal(await f.page.getByText('Configure product').count(), 0, 'no picker in this host, no button');
  await row('Heavyweight').locator('s-badge', { hasText: 'Free product' }).waitFor();
  assert.equal(await f.page.locator('s-badge', { hasText: 'Free product' }).count(), 1, 'only the chosen product');
  for (const [title, status] of [
    ['Draft polo', 'Shopify: Draft'],
    ['Old cap', 'Shopify: Archived'],
  ] as const) {
    const badge = row(title).locator('s-badge[tone="warning"]', { hasText: status });
    await badge.waitFor();
    assert.match(
      await row(title).innerText(),
      /Not visible to shoppers in Shopify/,
      `${title}: said, not only on hover`,
    );
    assert.equal(
      (await row(title).locator('s-tooltip').textContent())?.trim(),
      'Not visible to shoppers in Shopify',
      `${title}: tooltip`,
    );
  }
  assert.equal(
    await row('Heavyweight').locator('s-badge[tone="warning"]').count(),
    0,
    'an active product is not warned',
  );
  for (const width of [390, 320]) {
    await f.page.setViewportSize({ width, height: 900 });
    assert.ok(
      await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `the Products list fits a ${width}px viewport`,
    );
  }
  // With a row selected the header hides its column names but keeps them for screen readers; that hidden text
  // once widened the page on a phone (T4-6).
  await f.page.setViewportSize({ width: 1280, height: 900 });
  await f.page.getByRole('checkbox', { name: 'Select Draft polo' }).click();
  await f.page.getByText('1 selected', { exact: true }).waitFor();
  for (const width of [390, 320]) {
    await f.page.setViewportSize({ width, height: 900 });
    assert.ok(
      await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `the Products list with a selection fits a ${width}px viewport`,
    );
  }
});

// The page's own way to set up a product: Shopify's picker, then the editor a row click opens.
test('the Products list opens the picked product, and lets a store without products add one', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  let newActionsAllowed = true;
  await f.page.route('**/api/admin/billing', (route) => route.fulfill({ json: { ...free, newActionsAllowed } }));
  let products = [{ ...product, id: 'gid://shopify/Product/300', title: 'Plain tee' }];
  await f.page.addInitScript(() => {
    const host = window as unknown as {
      shopify: { resourcePicker?: unknown; intents?: unknown };
      pickerCalls: unknown[];
      answerPicker: (selection?: { id: string }[]) => void;
      createCalls: string[];
      finishCreation: (code: string) => void;
    };
    host.createCalls = [];
    host.shopify.intents = {
      invoke: async (intent: string) => {
        host.createCalls.push(intent);
        return {
          complete: new Promise((resolve) => {
            host.finishCreation = (code) => resolve({ code });
          }),
        };
      },
    };
    host.pickerCalls = [];
    host.shopify.resourcePicker = (options: unknown) => {
      host.pickerCalls.push(options);
      return new Promise((resolve) => {
        host.answerPicker = resolve;
      });
    };
  });
  const listed = Promise.withResolvers<void>();
  await f.page.route('**/api/admin/products?*', async (route) => {
    await listed.promise;
    await route.fulfill({ json: { products, nextCursor: null } });
  });
  const configure = f.page.locator('s-button[slot="primary-action"]', { hasText: 'Configure product' });
  const reading = f.page.waitForRequest('**/api/admin/products?*');
  await f.page.goto(`${f.base}/admin/products?locale=en&shop=selected-browser.myshopify.com`);
  await reading;
  assert.equal(await configure.count(), 0, 'not before the list is known');
  listed.resolve();
  await f.page.getByRole('link', { name: 'Plain tee' }).waitFor();
  const calls = () => f.page.evaluate(() => (window as unknown as { pickerCalls: unknown[] }).pickerCalls);
  const answer = (selection?: { id: string }[]) =>
    f.page.evaluate(
      (value) => (window as unknown as { answerPicker: (selection?: { id: string }[]) => void }).answerPicker(value),
      selection,
    );

  // Page actions belong to Shopify's title bar, which presses the element itself. A second press while
  // the picker is open does not open another one; cancelling does nothing.
  await configure.dispatchEvent('click');
  await configure.dispatchEvent('click');
  assert.deepEqual(await calls(), [
    {
      type: 'product',
      action: 'select',
      multiple: false,
      filter: { variants: false, hidden: true, archived: false },
    },
  ]);
  const listUrl = f.page.url();
  await answer();
  await configure.and(f.page.locator(':not([loading])')).waitFor({ state: 'attached' });
  assert.equal(f.page.url(), listUrl);

  await configure.dispatchEvent('click');
  await answer([]);
  await f.page.locator('s-banner[tone="warning"]', { hasText: 'The product could not be selected' }).waitFor();

  // The button stays busy while the editor loads, and is free again on a page that Back restored.
  // A 204 answer leaves the browser on this page.
  const editor = '**/admin/products/111/config*';
  await f.page.route(editor, (route) => route.fulfill({ status: 204 }));
  const leaving = f.page.waitForRequest(editor);
  await configure.dispatchEvent('click');
  await answer([{ id: 'gid://shopify/Product/111' }]);
  await leaving;
  await configure.and(f.page.locator('[loading]')).waitFor({ state: 'attached' });
  await f.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await configure.and(f.page.locator(':not([loading])')).waitFor({ state: 'attached' });
  await f.page.unroute(editor);

  await configure.dispatchEvent('click');
  await answer([{ id: 'gid://shopify/Product/111' }]);
  await f.page.waitForURL((url) => url.pathname === '/admin/products/111/config');
  assert.equal(new URL(f.page.url()).searchParams.get('shop'), 'selected-browser.myshopify.com');

  // Without a plan the button goes, as Home's does.
  newActionsAllowed = false;
  await f.page.goto(listUrl);
  await f.page.getByRole('link', { name: 'Plain tee' }).waitFor();
  await configure.waitFor({ state: 'detached' });

  newActionsAllowed = true;
  products = [];
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const add = f.page.locator('s-empty-state s-button', { hasText: 'Add product' });
  await add.waitFor();
  assert.equal(await configure.count(), 0);
  await add.click();
  assert.deepEqual(await f.page.evaluate(() => (window as unknown as { createCalls: string[] }).createCalls), [
    'create:shopify/Product',
  ]);
  products = [{ ...product, id: 'gid://shopify/Product/300', title: 'Plain tee' }];
  await f.page.evaluate(() => (window as unknown as { finishCreation: (code: string) => void }).finishCreation('ok'));
  await f.page.getByRole('link', { name: 'Plain tee' }).waitFor();
});
