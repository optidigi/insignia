import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MerchantDraftSchema } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { fixture, pickerDouble, product } from './support/selected-browser.mts';

const gid = (number: number | string) => `gid://shopify/Product/${number}`;
const copyLabels = {
  en: 'Copy setup to products',
  nl: 'Configuratie naar producten kopiëren',
  de: 'Einrichtung auf Produkte kopieren',
  fr: 'Copier la configuration vers des produits',
  es: 'Copiar configuración a productos',
  it: 'Copia la configurazione nei prodotti',
};
const numberOf = (url: string) => required(new URL(url).pathname.split('/').at(-2));

test('Copy reads only the chosen products, tells equal titles apart, and never copies over a setup', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.open();
  const configured = f.view().config;
  const unavailableImage = 'https://cdn.shopify.com/qa/unavailable-product.jpg';
  await f.page.route(unavailableImage, (route) => route.fulfill({ status: 404 }));
  const reads: string[] = [];
  let listed = 0;
  await f.page.route('**/api/admin/products?*', (route) => {
    listed++;
    return route.fallback();
  });
  const saved: string[] = [];
  await f.page.route(/\/api\/admin\/products\/\d+\/config$/, (route) => {
    const number = numberOf(route.request().url());
    if (route.request().method() !== 'GET') {
      saved.push(number);
      return route.fulfill({ json: { kind: 'saved', draftVersion: '1' } });
    }
    reads.push(number);
    if (number === '333') return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    const images = [{ ...required(product.images?.[0]), url: unavailableImage }];
    return route.fulfill({
      json: {
        product: { ...product, id: gid(number), title: 'Cap', images },
        // 300 and up already have a setup.
        config: Number(number) >= 300 ? configured : null,
      },
    });
  });
  await f.page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: 'Copy setup to products' })
    .evaluate((button: HTMLElement) => button.click());
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const press = (slot: string) => dialog.locator(`s-button[slot="${slot}"]`).getByRole('button').click();
  await dialog.locator('.placement-setup-copy__chooser s-button').getByRole('button').click();
  // Two free products, thirty with a setup, one that can't be read, and the source itself.
  const numbers = [222, 223, ...Array.from({ length: 30 }, (_, index) => 300 + index), 333, 111];
  await picker.answer(
    1,
    numbers.map((number) => ({ id: gid(number), title: number === 111 ? product.title : 'Cap' })),
  );
  await dialog.getByText('To · 34 products', { exact: true }).waitFor();
  assert.deepEqual(reads, [], 'choosing reads no setup');
  await press('primary-action');
  const review = dialog.locator('.placement-setup-copy__review');
  const blockers = review.locator('.placement-setup-copy__blocker');
  await blockers.first().waitFor();
  assert.equal(listed, 0, 'the catalog is not read');
  assert.equal(await blockers.count(), 32);
  await blockers.filter({ hasText: 'Cap · #300' }).getByText('This product already has a setup.').waitFor();
  await blockers.filter({ hasText: 'Cap · #333' }).getByText('Product is unavailable in this catalog.').waitFor();
  await blockers
    .filter({ hasText: product.title })
    .getByText('The source product is also selected as a target.')
    .waitFor();
  const copy = dialog.locator('s-button[slot="primary-action"]');
  assert.ok(await copy.and(f.page.locator('[disabled]')).count(), 'nothing can be copied before they are out');
  const readBefore = reads.length;
  await blockers.filter({ hasText: 'Cap · #300' }).getByRole('button').click();
  await f.page.waitForFunction(() => document.querySelectorAll('.placement-setup-copy__blocker').length === 31);
  await review.getByRole('button', { name: 'Remove all of these' }).click();
  await blockers.first().waitFor({ state: 'detached' });
  assert.equal(reads.length, readBefore, 'taking products out reads nothing again');
  assert.equal(
    await f.page.evaluate(() => !!document.activeElement?.closest('[data-copy-stage]')),
    true,
    'the focus stays in the dialog',
  );
  const destinations = review.locator('.placement-setup-copy__destination');
  assert.deepEqual(await destinations.locator('s-text').allInnerTexts(), ['Cap · #222', 'Cap · #223']);
  await destinations.locator('s-icon[type="product"]').first().waitFor({ timeout: 3000 });
  assert.equal(f.mutations.length, 0);
  await press('primary-action');
  await dialog.locator('.placement-setup-copy__results').waitFor();
  await dialog.locator('s-button[slot="primary-action"]:not([loading])', { hasText: 'Close' }).waitFor();
  assert.deepEqual([...new Set(saved)], ['222', '223'], 'only the products without a setup are written');
});

test('the Products list copies the saved setup of the selected product to chosen products', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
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
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [configured], nextCursor: null } }),
  );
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
  const checkbox = dialog.locator('s-checkbox');
  const choose = dialog.locator('.placement-setup-copy__chooser s-button').getByRole('button');
  await choose.waitFor();
  assert.deepEqual(reads, ['111', '111'], 'no destination is read before it is chosen');
  assert.match(await dialog.innerText(), /From · Saved draft/);
  const set = (locator: typeof checkbox, checked: boolean) =>
    locator.evaluate((element: HTMLElementTagNameMap['s-checkbox'], value) => {
      element.checked = value;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, checked);
  const press = (slot: string) =>
    dialog.locator(`s-button[slot="${slot}"]`).evaluate((button: HTMLElement) => button.click());
  await choose.click();
  await picker.answer(1, [{ id: target, title: 'Empty target' }]);
  await dialog.locator('.placement-setup-copy__chooser').getByText('Empty target', { exact: true }).waitFor();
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
  const picker = await pickerDouble(f.page);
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
  const chooser = dialog.locator('.placement-setup-copy__chooser');
  await chooser.locator('s-button').getByRole('button').click();
  await picker.answer(1, [{ id: 'gid://shopify/Product/222', title: 'Held target' }]);
  await chooser.getByText('Held target', { exact: true }).waitFor();
  await dialog.locator('s-button[slot="primary-action"]').evaluate((el: HTMLElement) => el.click());
  await started;
  await dialog.locator('s-button[slot="secondary-actions"]').evaluate((el: HTMLElement) => el.click());
  await chooser.waitFor({ timeout: 1500 });
  assert.equal(await chooser.getByText('Held target', { exact: true }).count(), 1);
  assert.equal(f.mutations.length, 0);
});

test('the copy dialog and its blockers fit a phone in every language', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.page.setViewportSize({ width: 390, height: 844 });
  const { config } = f.view();
  await f.page.route(/\/api\/admin\/products\/2\d\d\/config$/, (route) =>
    route.fulfill({ json: { product: { ...product, id: gid(numberOf(route.request().url())) }, config } }),
  );
  const fits = () =>
    f.page.evaluate(() => {
      const dialog = document.querySelector('.placement-setup-copy');
      return document.documentElement.scrollWidth <= innerWidth && !!dialog && dialog.scrollWidth <= dialog.clientWidth;
    });
  for (const [locale, copyLabel] of Object.entries(copyLabels)) {
    await f.page.goto(`${f.base}/admin/products/111/config?locale=${locale}`);
    await f.page
      .locator('s-menu#placement-page-actions s-button:not([disabled])')
      .first()
      .waitFor({ state: 'attached' });
    await f.page.evaluate(() => document.fonts.ready);
    const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
    await f.page
      .locator('s-menu#placement-page-actions s-button')
      .filter({ hasText: copyLabel })
      .evaluate((button: HTMLElement) => button.click());
    await dialog.locator('.placement-setup-copy__chooser s-button').getByRole('button').click();
    await picker.answer(1, [
      { id: gid(222), title: 'Heavyweight organic cotton hooded sweatshirt with a long name' },
      { id: gid(223), title: 'Cap' },
    ]);
    await dialog.locator('.placement-setup-copy__destination').first().waitFor();
    assert.ok(await fits(), `${locale}: chosen products`);
    await dialog.locator('s-button[slot="primary-action"]').getByRole('button').click();
    await dialog.locator('.placement-setup-copy__blocker').first().waitFor();
    assert.ok(await fits(), `${locale}: blockers`);
    assert.doesNotMatch(await dialog.innerText(), /placementSetupCopyDialog|\{\{/, locale);
  }
  assert.equal(f.mutations.length, 0);
});
