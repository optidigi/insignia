import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, includes, product } from './support/selected-browser.mts';

// Built Products list with real Polaris (pre-resubmission testing, T2-3, T3b-3 and T4-6).
const published = { state: 'published', methods: ['Embroidery', 'Screen printing'], locations: ['Left chest'] };

test('the Products list marks products the plan leaves out and products shoppers cannot see in Shopify, and fits a phone', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { billing: { includedProducts: includes('300') } });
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
          {
            ...product,
            id: 'gid://shopify/Product/302',
            title: 'Old cap',
            status: 'ARCHIVED',
            configurationSummary: { state: 'draft', methods: [], locations: [] },
          },
          {
            ...product,
            id: 'gid://shopify/Product/303',
            title: 'Gift voucher',
            isGiftCard: true,
            configurationSummary: { state: 'draft', methods: [], locations: [] },
          },
          {
            ...product,
            id: 'gid://shopify/Product/304',
            title: 'Secret mug',
            status: 'UNLISTED',
            configurationSummary: { state: 'draft', methods: [], locations: [] },
          },
          {
            ...product,
            id: 'gid://shopify/Product/305',
            title: 'Future bag',
            status: 'A_STATUS_SHOPIFY_ADDS_LATER',
            configurationSummary: { state: 'draft', methods: [], locations: [] },
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const row = (title: string) => f.page.locator('#admin-route-content tbody tr').filter({ hasText: title });
  await row('Draft polo').waitFor();
  assert.equal(await f.page.getByText('Configure product').count(), 0, 'no picker in this host, no button');
  await row('Heavyweight').locator('s-badge', { hasText: 'Published' }).waitFor();
  await row('Draft polo').locator('s-badge[tone="warning"]', { hasText: 'Unavailable' }).waitFor();
  assert.equal(
    await f.page.getByText('Unavailable', { exact: true }).count(),
    1,
    'only published and not the chosen product',
  );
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
  // Customers can still buy an unlisted product with a direct link: grey text, no warning. An active product and a
  // status this list doesn't know say nothing (#1355).
  await row('Secret mug').locator('s-text[color="subdued"]', { hasText: 'Shopify: Unlisted' }).waitFor();
  assert.equal(await row('Secret mug').locator('s-badge[tone="warning"]').count(), 0);
  for (const title of ['Heavyweight', 'Future bag'])
    assert.doesNotMatch(await row(title).innerText(), /Shopify/, `${title}: no Shopify status`);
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
  const preview = f.page.locator('.resource-selection-desktop').getByText('Preview in store', { exact: true });
  await preview.first().waitFor();
  // Shopify can't sell a gift card customized, so there is nothing to look at in the store.
  await f.page.getByRole('checkbox', { name: 'Select Draft polo' }).click();
  await f.page.getByRole('checkbox', { name: 'Select Gift voucher' }).click();
  await preview.first().waitFor({ state: 'detached' });
  for (const width of [390, 320]) {
    await f.page.setViewportSize({ width, height: 900 });
    assert.ok(
      await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `the Products list with a selection fits a ${width}px viewport`,
    );
  }
});

// The page's own way to set up a product: Shopify's picker, then the editor a row click opens.
test('the Products list opens the picked product, also from its empty state', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  let newActionsAllowed = true;
  await f.page.route('**/api/admin/billing', (route) =>
    route.fulfill({ json: { status: 'active', newActionsAllowed } }),
  );
  let products = [{ ...product, id: 'gid://shopify/Product/300', title: 'Plain tee' }];
  await f.page.addInitScript(() => {
    const host = window as unknown as {
      shopify: { resourcePicker?: unknown };
      pickerCalls: unknown[];
      answerPicker: (selection?: { id: string }[]) => void;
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
      filter: { variants: false, hidden: true, archived: false, query: 'gift_card:false' },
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

  // Nothing is set up yet: one short sentence, and the same button in the page itself.
  products = [];
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const empty = f.page.locator('s-empty-state');
  await f.page.getByText('No products set up yet', { exact: true }).waitFor();
  await f.page.waitForLoadState('networkidle');
  assert.equal(await empty.locator('s-button').count(), 0, 'without a plan there is nothing to start');
  newActionsAllowed = true;
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await configure.waitFor();
  assert.equal(await configure.count(), 1);
  // Polaris draws the button itself a moment after the element is there. A second one would refuse this wait.
  await empty.getByRole('button', { name: 'Configure product' }).waitFor();
  await empty.getByRole('button', { name: 'Configure product' }).click();
  await answer([{ id: 'gid://shopify/Product/111' }]);
  await f.page.waitForURL((url) => url.pathname === '/admin/products/111/config');
});

// The list holds only products that are set up, so a search for another product leads to nothing.
test('a search without a result says how a product gets into the list, with the button that does it', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  await f.page.addInitScript(() => {
    (window as unknown as { shopify: { resourcePicker?: unknown } }).shopify.resourcePicker = async () => undefined;
  });
  await f.page.route('**/api/admin/products?*', (route) => {
    const searched = new URL(route.request().url()).searchParams.get('q');
    return route.fulfill({ json: { products: searched ? [] : [product], nextCursor: null } });
  });
  await f.page.goto(`${f.base}/admin/products?locale=en&q=polo`);
  await f.page
    .getByText('Only products you’ve set up are listed. Add another with “Configure product”.', { exact: true })
    .waitFor();
  const configure = f.page.locator('s-button', { hasText: 'Configure product' });
  await f.page.locator('s-empty-state').getByRole('button', { name: 'Configure product' }).waitFor();
  assert.equal(await configure.count(), 1, 'said once');
  await f.page.locator('s-empty-state').getByRole('button', { name: 'Show all products' }).click();
  await f.page.getByRole('link', { name: product.title }).waitFor();
  assert.equal(await configure.count(), 1);
});

type Creation = { createCalls: string[]; finishCreation: (result: unknown) => void };
test('without Shopify’s picker the empty Products list adds a product and leads on to its editor', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.addInitScript(() => {
    const host = window as unknown as { shopify: { intents?: unknown } } & Creation;
    host.createCalls = [];
    host.shopify.intents = {
      invoke: async (intent: string) => {
        host.createCalls.push(intent);
        return {
          complete: new Promise((resolve) => {
            host.finishCreation = resolve;
          }),
        };
      },
    };
  });
  await f.page.route('**/api/admin/products?*', (route) => route.fulfill({ json: { products: [], nextCursor: null } }));
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const add = f.page.locator('s-empty-state s-button', { hasText: 'Add product' });
  await add.waitFor();
  await add.click();
  assert.deepEqual(await f.page.evaluate(() => (window as unknown as Creation).createCalls), [
    'create:shopify/Product',
  ]);
  const finish = (result: unknown) =>
    f.page.evaluate((value) => (window as unknown as Creation).finishCreation(value), result);
  await finish({ code: 'closed' });
  await add.and(f.page.locator(':not([loading])')).waitFor();
  assert.equal(await f.page.locator('s-banner[tone="success"]').count(), 0);

  // Shopify does not promise the new product's ID; without it the page still says what happened.
  await add.click();
  await finish({ code: 'ok' });
  await f.page.locator('s-banner[tone="success"]', { hasText: 'The product was added to Shopify' }).waitFor();

  await add.click();
  await finish({ code: 'ok', data: { id: 'gid://shopify/Product/222' } });
  await f.page.waitForURL((url) => url.pathname === '/admin/products/222/config');
});

test('an address with one of Shopify’s own cursors opens the first page', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const cursors: (string | null)[] = [];
  await f.page.route('**/api/admin/products?*', (route) => {
    cursors.push(new URL(route.request().url()).searchParams.get('cursor'));
    return route.fulfill({ json: { products: [product], nextCursor: null } });
  });
  await f.page.goto(`${f.base}/admin/products?locale=en&cursor=eyJsYXN0X2lkIjoxfQ&trail=eyJsYXN0X2lkIjoxfQ`);
  await f.page.getByRole('link', { name: product.title }).waitFor();
  assert.deepEqual(cursors, [null]);
  assert.equal(new URL(f.page.url()).searchParams.has('cursor'), false);
});
