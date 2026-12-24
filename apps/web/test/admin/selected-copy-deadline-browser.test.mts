import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type MerchantDraft, MerchantDraftSchema, type SelectedProductSetup } from '@insignia/contracts';
import { required } from './support/fixtures.mts';
import { fixture, pickerDouble, product } from './support/selected-browser.mts';

type Page = Awaited<ReturnType<typeof fixture>>['page'];
const gid = (number: number | string) => `gid://shopify/Product/${number}`;
const copyLabels = {
  en: 'Copy setup to products',
  nl: 'Configuratie naar producten kopiëren',
  de: 'Einrichtung auf Produkte kopieren',
  fr: 'Copier la configuration vers des produits',
  es: 'Copiar configuración a productos',
  it: 'Copia la configurazione nei prodotti',
};
const openCopy = (page: Page, label = copyLabels.en) =>
  page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: label })
    .evaluate((button: HTMLElement) => button.click());
const emptyDraft = {
  selectedSetup: undefined,
  methods: [],
  placements: [],
  pricingRules: [],
  labels: undefined,
  geometry: { version: 'm5-geometry-v1', views: [{ id: 'front', variantImages: [], placements: [] }], steps: [] },
};
const numberOf = (url: string) => required(new URL(url).pathname.split('/').at(-2));

test('Copy writes only the chosen products without a setup, and names the ones it skips', {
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
  await openCopy(f.page);
  // Two free products, thirty with a setup, one that can't be read, and the source itself.
  const numbers = [222, 223, ...Array.from({ length: 30 }, (_, index) => 300 + index), 333, 111];
  await picker.answer(
    1,
    numbers.map((number) => ({ id: gid(number), title: number === 111 ? product.title : 'Cap' })),
  );
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const review = dialog.locator('.placement-setup-copy__review');
  await review.getByText('To · 2 products', { exact: true }).waitFor();
  assert.equal(listed, 0, 'the catalog is not read');
  const destinations = review.locator('.placement-setup-copy__destination');
  assert.deepEqual(await destinations.locator('s-text').allInnerTexts(), ['Cap · #222', 'Cap · #223']);
  await destinations.locator('s-icon[type="product"]').first().waitFor({ timeout: 3000 });

  // One calm notice for the normal skips, closed while there are many; the unreadable one stands apart.
  const skipped = review.locator('s-banner[tone="info"]');
  assert.equal(await skipped.count(), 1);
  assert.equal(await skipped.getAttribute('heading'), '31 products will be skipped');
  const names = skipped.locator('.placement-setup-copy__named > div');
  assert.equal(await names.first().isVisible(), false);
  await f.page.waitForFunction(() => !!document.activeElement?.closest('[data-copy-stage]'));
  await skipped.locator('summary').press('Enter');
  await names.first().waitFor();
  assert.equal(await names.count(), 31);
  await names.filter({ hasText: 'Cap · #300' }).getByText('This product already has a setup.').waitFor();
  await names.filter({ hasText: product.title }).getByText('You’re copying from this product.').waitFor();
  const unread = review.locator('s-banner[tone="warning"]');
  assert.equal(await unread.getAttribute('heading'), '1 product couldn’t be checked and won’t get a copy');
  assert.deepEqual(await unread.locator('.placement-setup-copy__named > div').allInnerTexts(), ['Cap · #333']);
  assert.equal(await review.getByRole('button', { name: /Remove/ }).count(), 0);

  // Nothing has to be taken out by hand.
  await dialog.locator('s-button', { hasText: 'Copy to 2 products' }).getByRole('button').click();
  await dialog.locator('.placement-setup-copy__results').waitFor();
  await dialog.locator('s-button[slot="primary-action"]:not([loading])', { hasText: 'Close' }).waitFor();
  assert.deepEqual([...new Set(saved)], ['222', '223'], 'only the products without a setup are written');
  assert.deepEqual(
    reads.filter((number) => number === '300'),
    ['300'],
    'a skipped product is not read again',
  );
});

test('the opening dialog leaves the focus on what the merchant already reached', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.open();
  const configured = f.view().config;
  await f.page.route(/\/api\/admin\/products\/2\d\d\/config$/, (route) =>
    route.fulfill({
      json: { product: { ...product, id: gid(numberOf(route.request().url())), title: 'Cap' }, config: configured },
    }),
  );
  await openCopy(f.page);
  await picker.answer(
    1,
    Array.from({ length: 8 }, (_, index) => ({ id: gid(220 + index), title: 'Cap' })),
  );
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const summary = dialog.locator('s-banner[tone="info"] summary');
  await summary.waitFor();
  await f.page.waitForFunction(() => !!document.activeElement?.closest('[data-copy-stage]'));
  const afterShow = () => dialog.evaluate((modal) => modal.dispatchEvent(new Event('aftershow')));
  // From outside, the focus still goes to the dialog's content.
  await f.page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await afterShow();
  assert.equal(await f.page.evaluate(() => document.activeElement?.hasAttribute('data-copy-stage')), true);

  await summary.focus();
  await afterShow();
  assert.equal(await summary.evaluate((element) => document.activeElement === element), true);
  await f.page.keyboard.press('Enter');
  await dialog.locator('s-banner[tone="info"] .placement-setup-copy__named > div').first().waitFor();
});

test('when every product is skipped nothing can be copied; an unreadable one can be read again', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.open();
  const configured = f.view().config;
  let readable = false;
  await f.page.route(/\/api\/admin\/products\/2\d\d\/config$/, (route) => {
    const number = numberOf(route.request().url());
    if (number === '223' && !readable) return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    return route.fulfill({
      json: {
        product: { ...product, id: gid(number), title: `Cap ${number}` },
        config: number === '222' ? configured : null,
      },
    });
  });
  await openCopy(f.page);
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  await picker.answer(1, [{ id: gid(222), title: 'Cap 222' }]);
  await dialog.getByText('None of the chosen products can get a copy.').waitFor();
  assert.equal(await dialog.locator('s-banner[tone="info"]').getAttribute('heading'), '1 product will be skipped');
  const copy = dialog.locator('s-button[slot="primary-action"]').getByRole('button');
  assert.equal(await copy.isDisabled(), true);
  const change = dialog.locator('s-button', { hasText: 'Change products' }).getByRole('button');
  assert.equal(await change.isEnabled(), true);
  await change.click();
  await picker.answer(2, [
    { id: gid(222), title: 'Cap 222' },
    { id: gid(223), title: 'Cap 223' },
  ]);
  const unread = dialog.locator('s-banner[tone="warning"]');
  await unread.getByText('Cap 223').waitFor();
  assert.equal(await copy.isDisabled(), true);
  readable = true;
  await unread.getByRole('button', { name: 'Try again' }).click();
  await dialog.getByText('To · 1 product', { exact: true }).waitFor();
  assert.equal(await unread.count(), 0);
  assert.equal(await copy.isEnabled(), true);
  assert.equal((await picker.calls()).length, 2, 'reading again needs no new choice');
  assert.equal(f.mutations.length, 0);
});

test('a setup made after the review is not copied over; what failed can be finished on the next press', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.open();
  const configured = f.view().config;
  let made = false;
  let reachable = true;
  const written: string[] = [];
  await f.page.route(/\/api\/admin\/products\/2\d\d\/config$/, (route) => {
    const number = numberOf(route.request().url());
    if (route.request().method() !== 'GET') {
      written.push(number);
      return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    }
    if (number === '223' && !reachable) return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    return route.fulfill({
      json: {
        product: { ...product, id: gid(number), title: `Cap ${number}` },
        config: number === '222' && made ? configured : null,
      },
    });
  });
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const button = (name: string) => dialog.locator('s-button', { hasText: name }).getByRole('button');
  await openCopy(f.page);
  await picker.answer(1, [
    { id: gid(222), title: 'Cap 222' },
    { id: gid(223), title: 'Cap 223' },
  ]);
  await dialog.getByText('To · 2 products', { exact: true }).waitFor();
  made = true;
  reachable = false;
  await button('Copy to 2 products').click();
  const results = dialog.locator('.placement-setup-copy__result');
  await results.filter({ hasText: 'Cap 222' }).getByText('This product already has a setup.').waitFor();
  await results.filter({ hasText: 'Cap 223' }).getByText('The saved setup could not be checked.').waitFor();
  assert.deepEqual(written, [], 'neither product is written');
  await dialog.locator('s-button[slot="primary-action"]:not([loading])').getByRole('button').click();
  await dialog.waitFor({ state: 'detached' });

  // The next press shows what is left to finish instead of the picker.
  await openCopy(f.page);
  await results.filter({ hasText: 'Cap 223' }).waitFor();
  assert.equal(await dialog.getAttribute('heading'), 'Previous copy results');
  assert.equal((await picker.calls()).length, 1);
  // A new copy can start from there; cancelling that comes back to the earlier results.
  await button('Choose products').click();
  await picker.answer(2);
  await results.filter({ hasText: 'Cap 223' }).waitFor();
  assert.deepEqual((await picker.calls())[1]?.options.selectionIds, []);
  reachable = true;
  await button('Retry failed targets').click();
  await results.filter({ hasText: 'Cap 223' }).getByText('The draft could not be copied.').waitFor();
  assert.deepEqual([...new Set(written)], ['223'], 'only the failed product is tried again');
  await button('Choose products').click();
  await picker.answer(3, [{ id: gid(224), title: 'Cap 224' }]);
  await dialog.locator('.placement-setup-copy__review').getByText('Cap 224', { exact: true }).waitFor();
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
  const method = required(draft.selectedSetup.product.methods[0]);
  Object.assign(method, { pricing: 'product', amount: '' });
  required(required(front.placements[0]).sizes[0]).prices = { [method.id]: '4.00' };
  draft.selectedSetup.methodBindings = {};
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
  let slow = false;
  await f.page.route('**/api/admin/products/*/config', async (route) => {
    const id = required(new URL(route.request().url()).pathname.split('/').at(-2));
    if (route.request().method() !== 'GET') {
      assert.equal(id, '222');
      return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    }
    reads.push(id);
    if (slow) await new Promise((done) => setTimeout(done, 1500));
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
  // Cancelling the first pick opens nothing and gives the focus back.
  await picker.answer(1);
  await dialog.waitFor({ state: 'detached' });
  await f.page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Copy setup to products');
  assert.deepEqual(reads, ['111', '111'], 'no destination is read before it is chosen');
  await f.page.keyboard.press('Enter');
  const set = (locator: typeof checkbox, checked: boolean) =>
    locator.evaluate((element: HTMLElementTagNameMap['s-checkbox'], value) => {
      element.checked = value;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, checked);
  const press = (slot: string) =>
    dialog.locator(`s-button[slot="${slot}"]`).evaluate((button: HTMLElement) => button.click());
  await picker.answer(2, [{ id: target, title: 'Empty target' }]);
  await dialog.locator('.placement-setup-copy__review').waitFor();
  assert.match(await dialog.innerText(), /From · Saved draft/);
  const back = dialog.locator('s-checkbox[name="copySetupViews"]').nth(1);
  await back.waitFor({ state: 'attached' });
  const text = await dialog.innerText();
  for (const shown of ['Front', 'Empty target', product.title]) assert.ok(text.includes(shown), shown);
  await set(back, false);
  const prices = dialog.locator('s-checkbox[name="copySetupPrices"]');
  await set(prices, true);
  await press('secondary-actions');
  await picker.answer(3, [
    { id: target, title: 'Empty target' },
    { id: 'gid://shopify/Product/223', title: 'Second target' },
  ]);
  await dialog.getByText('To · 1 product', { exact: true }).waitFor();
  assert.equal(
    await prices.evaluate((element: HTMLElementTagNameMap['s-checkbox']) => element.checked),
    true,
    'changing products keeps the prices choice',
  );
  assert.equal(await back.evaluate((element: HTMLElementTagNameMap['s-checkbox']) => element.checked), false);
  assert.equal(f.mutations.length, 0);

  // A copy that failed is shown on the next press, also when the source takes longer than the picker waits.
  await dialog.locator('s-button', { hasText: 'Copy to 1 product' }).getByRole('button').click();
  const failed = dialog.locator('.placement-setup-copy__result').filter({ hasText: 'Empty target' });
  await failed.waitFor();
  await dialog.locator('s-button[slot="primary-action"]:not([loading])').getByRole('button').click();
  await dialog.waitFor({ state: 'detached' });
  slow = true;
  await f.page.getByRole('button', { name: 'Copy setup to products' }).click();
  await failed.waitFor();
  assert.equal((await picker.calls()).length, 3, 'the picker does not open over what is left to finish');
});

test('the editor, with an unsaved own price, and the Products list copy the same method links', {
  timeout: 45000,
}, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  const { config } = f.view();
  assert.ok(config);
  const draft = MerchantDraftSchema.parse(config.draft);
  const setup = required(draft.selectedSetup);
  const [method] = setup.product.methods;
  const placement = required(required(setup.product.views[0]).placements[0]);
  const [small] = placement.sizes;
  assert.ok(method && small);
  const { prices } = required(setup.methodBindings[method.id]);
  // Two sizes with a price each: both follow the method, until the merchant types one of them.
  Object.assign(method, { pricing: 'product', amount: '' });
  small.prices = { [method.id]: '3.50' };
  placement.sizes.push({ ...small, id: 'large', name: 'Large' });
  prices['["chest","large"]'] = { source: 'catalog', value: '3.50' };
  let source = draft;
  const written: SelectedProductSetup[] = [];
  const stored = new Map<string, MerchantDraft>();
  await f.page.route(/\/api\/admin\/products\/\d+\/config$/, (route) => {
    const number = numberOf(route.request().url());
    if (route.request().method() === 'GET')
      return route.fulfill({
        json:
          number === '111'
            ? { product, config: { ...config, draft: source } }
            : {
                product: { ...product, id: gid(number), title: 'Cap' },
                config: {
                  ...config,
                  configId: `config-${number}`,
                  draftVersion: stored.has(number) ? '2' : '1',
                  draft: stored.get(number) ?? { ...draft, ...emptyDraft },
                },
              },
      });
    if (number === '111') return route.fallback();
    const saved = MerchantDraftSchema.parse(route.request().postDataJSON().draft);
    stored.set(number, saved);
    written.push(required(saved.selectedSetup));
    return route.fulfill({ json: { kind: 'saved', draftVersion: '2' } });
  });
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const copyTo = async (pick: number, number: number) => {
    await picker.answer(pick, [{ id: gid(number), title: 'Cap' }]);
    const prices = dialog.locator('s-checkbox[name="copySetupPrices"]');
    await prices.waitFor({ state: 'attached' });
    await prices.evaluate((element: HTMLElementTagNameMap['s-checkbox']) => {
      element.checked = true;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await dialog.locator('s-button', { hasText: 'Copy to 1 product' }).getByRole('button').click();
    await f.page.locator('s-modal[heading="Setup copied"]').waitFor({ state: 'attached' });
  };
  await f.open();
  await f.page.getByRole('textbox', { name: 'Price for Large' }).fill('8.00');
  await openCopy(f.page);
  await copyTo(1, 222);

  // The same edit, now saved, copied from the list.
  source = structuredClone(draft);
  const saved = required(source.selectedSetup);
  required(required(saved.product.views[0]).placements[0]?.sizes[1]).prices = { [method.id]: '8.00' };
  required(saved.methodBindings[method.id]).prices['["chest","large"]'] = { source: 'product', value: '8.00' };
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [product], nextCursor: null } }),
  );
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('checkbox', { name: `Select ${product.title}` }).click();
  await f.page.getByRole('button', { name: 'Copy setup to products' }).click();
  await copyTo(1, 223);

  const links = written.map(({ product, methodBindings }) => {
    const { id, sizes } = required(required(product.views[0]).placements[0]);
    const { prices, ...texts } = required(methodBindings[method.id]);
    assert.equal(Object.keys(prices).length, 3);
    return { texts, own: prices.default, sizes: sizes.map((size) => prices[JSON.stringify([id, size.id])]) };
  });
  const { prices: _, ...texts } = required(saved.methodBindings[method.id]);
  const follows = { source: 'catalog', value: '3.50' };
  const expected = { texts, own: follows, sizes: [follows, { source: 'product', value: '8.00' }] };
  assert.deepEqual(links, [expected, expected]);
  assert.deepEqual(
    written.map((setup) => setup.product.id),
    [gid(222), gid(223)],
  );
});

test('Change products works while the chosen product is still being read', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.open();
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  await f.page.route(/\/api\/admin\/products\/22\d\/config$/, async (route) => {
    const number = numberOf(route.request().url());
    if (number === '222') {
      started.resolve();
      await held.promise;
    }
    await route.fulfill({ json: { product: { ...product, id: gid(number) }, config: null } }).catch(() => {});
  });
  await openCopy(f.page);
  await picker.answer(1, [{ id: gid(222), title: 'Held target' }]);
  await started.promise;
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  await dialog.locator('s-button', { hasText: 'Change products' }).getByRole('button').click();
  await picker.answer(2, [{ id: gid(223), title: 'Other target' }]);
  await dialog.getByText('To · 1 product', { exact: true }).waitFor({ timeout: 3000 });
  assert.deepEqual((await picker.calls())[1]?.options.selectionIds, [{ id: gid(222) }]);
  assert.equal(f.mutations.length, 0);
});

test('the end of reading leaves the focus on a button the merchant already reached', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.open();
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  await f.page.route(/\/api\/admin\/products\/222\/config$/, async (route) => {
    await held.promise;
    await route.fulfill({ json: { product: { ...product, id: gid(222) }, config: null } }).catch(() => {});
  });
  await openCopy(f.page);
  await picker.answer(1, [{ id: gid(222), title: 'Held target' }]);
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const change = dialog.locator('s-button', { hasText: 'Change products' });
  await change.getByRole('button').focus();
  // Past the opening animation, so that only the end of reading can move it.
  await f.page.waitForTimeout(600);
  await change.getByRole('button').focus();
  held.resolve();
  await dialog.getByText('To · 1 product', { exact: true }).waitFor();
  await f.page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  assert.equal(await change.evaluate((element) => document.activeElement === element), true);
});

test('the copy dialog and its notices fit a phone in every language', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const picker = await pickerDouble(f.page);
  await f.page.setViewportSize({ width: 390, height: 844 });
  const { config } = f.view();
  await f.page.route(/\/api\/admin\/products\/2\d\d\/config$/, (route) => {
    const number = numberOf(route.request().url());
    return number === '290'
      ? route.fulfill({ status: 503, json: { error: 'Unavailable' } })
      : route.fulfill({ json: { product: { ...product, id: gid(number) }, config } });
  });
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
    await openCopy(f.page, copyLabel);
    await picker.answer(1, [
      { id: gid(222), title: 'Heavyweight organic cotton hooded sweatshirt with a long name' },
      ...[223, 224, 225].map((number) => ({ id: gid(number), title: 'Cap' })),
      { id: gid(290), title: 'Unreadable' },
    ]);
    await dialog.locator('s-banner[tone="info"] summary').click();
    await dialog.locator('s-banner[tone="info"] .placement-setup-copy__named > div').first().waitFor();
    await dialog.locator('s-banner[tone="warning"] .placement-setup-copy__named > div').first().waitFor();
    assert.ok(await fits(), locale);
    assert.doesNotMatch(await dialog.innerText(), /placementSetupCopyDialog|\{\{/, locale);
  }
  assert.equal(f.mutations.length, 0);
});
