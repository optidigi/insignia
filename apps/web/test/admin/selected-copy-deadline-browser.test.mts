import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { fixture, product } from './support/selected-browser.mts';

test('built Copy action discovers twenty products within its deadline and hydrates only the selected target for review', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  const ids = Array.from({ length: 20 }, (_, i) => `gid://shopify/Product/${222 + i}`);
  const unavailableImage = 'https://cdn.shopify.com/qa/unavailable-product.jpg';
  const destinationImage = { ...required(product.images?.[0]), url: unavailableImage };
  await f.page.route(unavailableImage, (route) => route.fulfill({ status: 404 }));
  let details = 0;
  await f.page.route('**/api/admin/products?*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1700));
    await route.fulfill({
      json: {
        products: ids.map((id, i) => ({
          ...product,
          id,
          title: i < 3 ? 'Copy target' : `Copy target ${i}`,
          configurationSummary: { state: i === 0 ? 'draft' : 'not_configured', methods: [], locations: [] },
        })),
        nextCursor: null,
      },
    });
  });
  await f.page.route(/\/api\/admin\/products\/2\d\d\/config$/, async (route) => {
    assert.equal(route.request().method(), 'GET');
    details++;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const id = `gid://shopify/Product/${new URL(route.request().url()).pathname.split('/').at(-2)}`;
    const index = ids.indexOf(id);
    await route.fulfill({
      json: {
        product: {
          ...product,
          id,
          title: index < 3 ? 'Copy target' : `Copy target ${index}`,
          images: [destinationImage],
        },
        config: null,
      },
    });
  });
  const started = Date.now();
  await f.page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: 'Copy setup to products' })
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const target = dialog.locator('s-checkbox[name="targetProducts"]').first();
  await target.waitFor({ state: 'attached' });
  const labels = await dialog
    .locator('s-checkbox[name="targetProducts"]')
    .evaluateAll((items) => items.map((item) => item.getAttribute('label')));
  assert.deepEqual(labels.slice(0, 3), ['Copy target · #222', 'Copy target · #223', 'Copy target · #224']);
  assert.equal(await target.evaluate((checkbox: HTMLElementTagNameMap['s-checkbox']) => checkbox.disabled), false);
  assert.ok(Date.now() - started < 10000);
  assert.equal(details, 0, 'Discovery must not hydrate unselected products');
  await target.evaluate((checkbox: HTMLElementTagNameMap['s-checkbox']) => {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await dialog
    .locator('s-button[slot="primary-action"]')
    .evaluate((button: HTMLElementTagNameMap['s-button']) => button.click());
  await dialog.locator('.placement-setup-copy__review').waitFor();
  await f.page.waitForFunction(
    () =>
      !document
        .querySelector('s-modal .placement-setup-copy__review')
        ?.closest('s-modal')
        ?.querySelector('s-button[slot="primary-action"]')
        ?.hasAttribute('disabled'),
  );
  const destination = dialog.locator('.placement-setup-copy__destination');
  await destination.getByText('Copy target · #222', { exact: true }).waitFor();
  await destination.locator('s-icon[type="product"]').waitFor({ timeout: 3000 });
  assert.equal(details, 1);
  assert.equal(f.mutations.length, 0);
});

test('the Products list copies the saved setup of the selected product to products chosen from the whole catalog', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const target = 'gid://shopify/Product/222';
  const view = f.view();
  assert.ok(view.config);
  const draft = MerchantDraftSchema.parse(view.config.draft);
  assert.ok(draft.selectedSetup);
  const front = required(draft.selectedSetup.product.views[0]);
  draft.selectedSetup.product.views.push({ ...front, id: 'back', name: 'Back', placements: [] });
  const configured = {
    ...product,
    configurationSummary: { state: 'draft', methods: ['Printing'], locations: ['Right chest'] },
  };
  const reads: string[] = [];
  await f.page.route('**/api/admin/products?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({
      json: {
        products: query.has('configuration')
          ? [configured]
          : [
              configured,
              {
                ...product,
                id: target,
                title: 'Empty target',
                configurationSummary: { state: 'not_configured', methods: [], locations: [] },
              },
            ],
        nextCursor: null,
      },
    });
  });
  let unavailable = true;
  await f.page.route('**/api/admin/products/*/config', (route) => {
    assert.equal(route.request().method(), 'GET');
    const id = required(new URL(route.request().url()).pathname.split('/').at(-2));
    reads.push(id);
    if (unavailable) return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    return route.fulfill({
      json:
        id === '222'
          ? { product: { ...product, id: target, title: 'Empty target' }, config: null }
          : { product, config: { ...view.config, draft } },
    });
  });
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('checkbox', { name: `Select ${product.title}` }).click();
  await f.page.getByRole('button', { name: 'Copy setup to products' }).click();
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  // A source that cannot be read is said, and can be read again.
  await dialog.locator('s-banner[tone="critical"]').waitFor({ state: 'attached' });
  unavailable = false;
  await dialog.locator('s-banner[tone="critical"] s-button').evaluate((button: HTMLElement) => button.click());
  const checkbox = dialog.locator('s-checkbox[name="targetProducts"]');
  await checkbox.waitFor({ state: 'attached' });
  assert.equal(await checkbox.getAttribute('label'), 'Empty target', 'the source is not a destination');
  assert.deepEqual(reads, ['111', '111'], 'no destination is read before it is chosen');
  assert.match(await dialog.innerText(), /From · Saved draft/);
  const set = (locator: typeof checkbox, checked: boolean) =>
    locator.evaluate((element: HTMLElementTagNameMap['s-checkbox'], value) => {
      element.checked = value;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, checked);
  const press = (slot: string) =>
    dialog.locator(`s-button[slot="${slot}"]`).evaluate((button: HTMLElement) => button.click());
  await set(checkbox, true);
  await press('primary-action');
  await dialog.locator('.placement-setup-copy__review').waitFor();
  const back = dialog.locator('s-checkbox[name="copySetupViews"]').nth(1);
  await back.waitFor({ state: 'attached' });
  const text = await dialog.innerText();
  for (const shown of ['Front', 'Empty target', product.title]) assert.ok(text.includes(shown), shown);
  await set(back, false);
  await press('secondary-actions');
  await dialog.locator('.placement-setup-copy__chooser').waitFor();
  await press('primary-action');
  await dialog.locator('.placement-setup-copy__review').waitFor();
  assert.equal(await back.evaluate((element: HTMLElementTagNameMap['s-checkbox']) => element.checked), false);
  assert.equal(f.mutations.length, 0);
});

test('built Copy Back restores its chooser while the selected hydration request is still held', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  let resolveStarted: () => void = () => {};
  let release: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({
      json: {
        products: [
          {
            ...product,
            id: 'gid://shopify/Product/222',
            title: 'Held target',
            configurationSummary: { state: 'not_configured', methods: [], locations: [] },
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await f.page.route('**/api/admin/products/222/config', async (route) => {
    resolveStarted();
    await held;
    await route
      .fulfill({ json: { product: { ...product, id: 'gid://shopify/Product/222' }, config: null } })
      .catch(() => {});
  });
  await f.page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: 'Copy setup to products' })
    .evaluate((el: HTMLElement) => el.click());
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const checkbox = dialog.locator('s-checkbox[name="targetProducts"]');
  await checkbox.waitFor({ state: 'attached' });
  await checkbox.evaluate((el: HTMLElementTagNameMap['s-checkbox']) => {
    el.checked = true;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await dialog.locator('s-button[slot="primary-action"]').evaluate((el: HTMLElement) => el.click());
  await started;
  await dialog.locator('s-button[slot="secondary-actions"]').evaluate((el: HTMLElement) => el.click());
  await dialog.locator('.placement-setup-copy__chooser').waitFor({ timeout: 1500 });
  assert.equal(await checkbox.evaluate((el: HTMLElementTagNameMap['s-checkbox']) => el.checked), true);
  assert.equal(f.mutations.length, 0);
});

test('Select shown takes the products without a setup, and the source has its own time limit', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  await f.page.clock.install();
  const catalog = Promise.withResolvers<void>();
  const source = Promise.withResolvers<void>();
  const view = f.view();
  const item = (number: number, state: string) => ({
    ...product,
    id: `gid://shopify/Product/${number}`,
    title: `Target ${number}`,
    configurationSummary: { state, methods: [], locations: [] },
  });
  const targets = [
    item(201, 'published'),
    item(202, 'draft'),
    ...Array.from({ length: 118 }, (_, index) => item(203 + index, 'not_configured')),
  ];
  await f.page.route('**/api/admin/products?*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has('configuration'))
      return route.fulfill({
        json: {
          products: [{ ...product, configurationSummary: { state: 'draft', methods: [], locations: [] } }],
          nextCursor: null,
        },
      });
    await catalog.promise;
    const start = query.has('cursor') ? 60 : 0;
    await route.fulfill({ json: { products: targets.slice(start, start + 60), nextCursor: start ? null : 'next' } });
  });
  await f.page.route('**/api/admin/products/111/config', async (route) => {
    await source.promise;
    await route.fulfill({ json: view });
  });
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('checkbox', { name: `Select ${product.title}` }).click();
  const discovery = f.page.waitForRequest((request) => request.url().includes('/api/admin/products?limit='));
  await f.page.getByRole('button', { name: 'Copy setup to products' }).click();
  await discovery;
  await f.page.clock.fastForward(7000);
  const reading = f.page.waitForRequest('**/api/admin/products/111/config');
  catalog.resolve();
  await reading;
  await f.page.clock.fastForward(7000);
  source.resolve();

  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const boxes = dialog.locator('s-checkbox[name="targetProducts"]');
  await boxes.first().waitFor({ state: 'attached' });
  const shown = dialog.locator('s-button', { hasText: 'Select shown' });
  const press = (locator: typeof shown) => locator.evaluate((button: HTMLElement) => button.click());
  await press(shown);
  await dialog.getByText('23 products selected').waitFor({ state: 'attached' });
  assert.deepEqual(
    await boxes.evaluateAll((items) =>
      items.slice(0, 3).map((element) => (element as HTMLElementTagNameMap['s-checkbox']).checked),
    ),
    [false, false, true],
    'a product with a setup stays out',
  );
  for (const total of [48, 73, 98, 100]) {
    await press(dialog.locator('s-button[icon="chevron-right"]'));
    await press(shown);
    await dialog.getByText(`${total} products selected`).waitFor({ state: 'attached' });
  }
  await shown.and(dialog.locator('[disabled]')).waitFor({ state: 'attached' });
  assert.equal(f.mutations.length, 0);
});
