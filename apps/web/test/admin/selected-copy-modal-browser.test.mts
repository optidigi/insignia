import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, pickerDouble, product } from './support/selected-browser.mts';

type Page = Awaited<ReturnType<typeof fixture>>['page'];
const target = { id: 'gid://shopify/Product/222', title: 'Blue cap' };
const press = (page: Page) =>
  page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: 'Copy setup to products' })
    .evaluate((button: HTMLElement) => button.click());
const closed = async (page: Page) => {
  await page.locator('.placement-setup-copy').waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-shopify-host-modal-scrim]').count(), 0);
};
const routeTarget = (page: Page) =>
  page.route('**/api/admin/products/222/config', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { product: { ...product, ...target }, config: null } })
      : route.fallback(),
  );

test('Copy Cancel releases its host scrim and host dismissal allows a fresh session', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { shopifyModal: true, deferShopifyModalDismiss: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  await f.open();
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const scrims = f.page.locator('[data-shopify-host-modal-scrim]');
  const review = dialog.locator('.placement-setup-copy__review');
  await press(f.page);
  await picker.answer(1, 'fails');
  await dialog.locator('s-banner').waitFor();
  await f.page.waitForFunction(() => document.querySelectorAll('[data-shopify-host-modal-scrim]').length === 1);
  const firstId = await dialog.getAttribute('id');
  assert.ok(firstId);
  await dialog.locator('s-button[slot="secondary-actions"]').evaluate((button: HTMLElement) => button.click());
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await scrims.count(), 0, 'Cancel must release the Shopify host scrim');
  await press(f.page);
  await picker.answer(2, [target]);
  await review.waitFor();
  assert.notEqual(await dialog.getAttribute('id'), firstId, 'Reopening creates a fresh session identity');
  await f.page.evaluate(() => window.finishShopifyModalDismiss());
  assert.equal(await dialog.count(), 1, 'A retired session callback must not close its replacement');
  await f.page.evaluate(() => window.dismissShopifyModal());
  await closed(f.page);
  await press(f.page);
  await picker.answer(3, [target]);
  await review.waitFor();
  assert.equal(await scrims.count(), 1);
  assert.equal(f.mutations.length, 0);
});

test('a slow start opens the picker without waiting, and cancelling it drops the late response', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  await f.open();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let reads = 0;
  await f.page.route('**/api/admin/preferences', async (route) => {
    if (++reads === 1) await release.promise;
    await route.fallback().catch(() => {});
  });
  const aborted = f.page.waitForEvent('requestfailed', {
    predicate: (request) => new URL(request.url()).pathname === '/api/admin/preferences',
  });
  await press(f.page);
  await picker.answer(1);
  await closed(f.page);
  assert.match((await aborted).failure()?.errorText ?? '', /abort|cancel/i);
  await press(f.page);
  release.resolve();
  await picker.answer(2, [target]);
  await f.page.locator('.placement-setup-copy__review').waitFor();
  assert.equal((await picker.calls()).length, 2);
  assert.equal(await f.page.locator('[data-shopify-host-modal-scrim]').count(), 1);
  assert.equal(f.mutations.length, 0);
});

test('a source that can’t be read is said before the picker opens; trying again goes on to it', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  await f.open();
  let fail = true;
  await f.page.route('**/api/admin/preferences', (route) =>
    fail ? route.fulfill({ status: 503, json: { error: 'Unavailable' } }) : route.fallback(),
  );
  await press(f.page);
  const error = f.page.locator('.placement-setup-copy s-banner[tone="critical"]');
  await error.waitFor();
  assert.equal((await picker.calls()).length, 0);
  fail = false;
  await error.getByRole('button', { name: 'Try again' }).click();
  await picker.answer(1, [target]);
  await f.page.locator('.placement-setup-copy__review').waitFor();
  assert.deepEqual(
    (await picker.calls()).map(({ scrims, dialogs }) => ({ scrims, dialogs })),
    [{ scrims: 0, dialogs: 0 }],
  );
});

test('closing after a second failed start leaves Copy ready for the next press', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  await f.open();
  let fail = true;
  let reads = 0;
  await f.page.route('**/api/admin/preferences', (route) => {
    reads++;
    return fail ? route.fulfill({ status: 503, json: { error: 'Unavailable' } }) : route.fallback();
  });
  await press(f.page);
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const error = dialog.locator('s-banner[tone="critical"]');
  await error.waitFor();
  const before = reads;
  const again = f.page.waitForResponse('**/api/admin/preferences');
  await error.getByRole('button', { name: 'Try again' }).click();
  await again;
  await f.page.waitForFunction(() => !document.querySelector('.placement-setup-copy s-spinner'));
  await error.waitFor();
  assert.ok(reads > before, 'the second try has failed as well');
  await dialog.locator('s-button[slot="secondary-actions"]').evaluate((button: HTMLElement) => button.click());
  await closed(f.page);
  fail = false;
  await press(f.page);
  await picker.answer(1, [target]);
  await f.page.locator('.placement-setup-copy__review').waitFor();
});

declare global {
  interface Window {
    copyPendingOriginalDismiss: () => void;
    copyPendingPending: (() => void)[];
    copyPendingHosts: Map<string, { onDismiss(): void; buttons: { label: string; onAction(): void }[] }>;
  }
}

for (const mode of ['Cancel', 'host-dismiss'] as const) {
  test(`Copy opening ${mode} retires a late host show without writes`, { timeout: 20000 }, async (t) => {
    const f = await fixture(t, { shopifyModal: true });
    const shopifyPicker = await pickerDouble(f.page);
    await f.page.addInitScript(() => {
      window.copyPendingPending = [];
      window.copyPendingHosts = new Map();
      const scrims = new Map<string, HTMLElement>();
      if (!window.shopify?._internal) throw new Error('Expected synthetic Shopify host');
      window.shopify._internal.modal = {
        show(id, options) {
          if (!id || !options) throw new Error('Expected routed host modal');
          const scrim = document.createElement('div');
          scrim.dataset.shopifyHostModalScrim = '';
          document.body.append(scrim);
          scrims.set(id, scrim);
          if (!options.onDismiss) throw new Error('Expected host dismissal callback');
          const buttons = (options.buttons ?? []).filter(
            (button): button is { label: string; onAction(): void } =>
              !!button &&
              typeof button === 'object' &&
              'label' in button &&
              typeof button.label === 'string' &&
              'onAction' in button &&
              typeof button.onAction === 'function',
          );
          window.copyPendingHosts.set(id, { onDismiss: options.onDismiss, buttons });
          return new Promise<void>((resolve) => window.copyPendingPending.push(resolve));
        },
        async hide(id) {
          const host = window.copyPendingHosts.get(id);
          if (!host) return;
          window.copyPendingHosts.delete(id);
          scrims.get(id)?.remove();
          host.onDismiss();
        },
      };
    });
    await f.open();
    const trigger = f.page
      .locator('s-menu#placement-page-actions s-button')
      .filter({ hasText: 'Copy setup to products' });
    await trigger.evaluate((button: HTMLElement) => button.click());
    await shopifyPicker.answer(1, 'fails');
    await f.page.waitForFunction(() => window.copyPendingPending.length === 1);
    const picker = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
    const originalId = await picker.getAttribute('id');
    await f.page.evaluate((mode) => {
      const entry = [...window.copyPendingHosts.entries()].at(-1);
      if (!entry) throw new Error('Expected pending modal');
      const [id, host] = entry;
      window.copyPendingOriginalDismiss = host.onDismiss;
      if (mode === 'Cancel') {
        const cancel = host.buttons.find((button) => button.label === 'Cancel');
        if (!cancel) throw new Error('Expected exported Cancel action');
        cancel.onAction();
      } else {
        window.copyPendingHosts.delete(id);
        document.querySelector('[data-shopify-host-modal-scrim]')?.remove();
        host.onDismiss();
      }
      window.copyPendingPending.shift()?.();
    }, mode);
    await picker.waitFor({ state: 'detached' });
    await f.page.locator('[data-shopify-host-modal-scrim]').waitFor({ state: 'detached' });
    assert.equal(await f.page.evaluate(() => window.copyPendingHosts.size), 0);

    assert.equal(f.mutations.length, 0);

    await trigger.evaluate((button: HTMLElement) => button.click());
    await shopifyPicker.answer(2, 'fails');
    await f.page.waitForFunction(() => window.copyPendingPending.length === 1);
    await f.page.evaluate(() => window.copyPendingPending.shift()?.());
    await picker.waitFor({ state: 'visible' });
    assert.notEqual(await picker.getAttribute('id'), originalId);
    await f.page.evaluate(async () => {
      window.copyPendingOriginalDismiss();
      await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await picker.isVisible(), true);
    await picker.locator('s-button[slot="secondary-actions"]').evaluate((button: HTMLElement) => button.click());
    await picker.waitFor({ state: 'detached' });
    await f.page.locator('[data-shopify-host-modal-scrim]').waitFor({ state: 'detached' });
    assert.equal(f.mutations.length, 0);
  });
}

test('Copy opens Shopify’s picker first, and steps aside for it when the products change', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  await f.open();
  const scrims = f.page.locator('[data-shopify-host-modal-scrim]');
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  const button = (name: string) => dialog.locator('s-button', { hasText: name }).getByRole('button');

  await f.page
    .locator('s-menu#placement-page-actions s-button')
    .filter({ hasText: 'Copy setup to products' })
    .evaluate((element: HTMLElement) => {
      element.click();
      element.click();
      requestAnimationFrame(() => element.click());
    });
  await f.page.waitForFunction(() => (window as unknown as { pickerCalls: unknown[] }).pickerCalls.length > 0);
  assert.equal(await scrims.count(), 0, 'no window of ours is behind the picker');
  await picker.answer(1);
  await closed(f.page);
  assert.deepEqual(await picker.calls(), [
    {
      options: {
        type: 'product',
        action: 'select',
        multiple: 100,
        selectionIds: [],
        filter: { variants: false, hidden: true, archived: false, query: 'gift_card:false' },
      },
      scrims: 0,
      dialogs: 0,
    },
  ]);

  await press(f.page);
  await picker.answer(2, [target]);
  const review = dialog.locator('.placement-setup-copy__review');
  await review.getByText('Blue cap', { exact: true }).waitFor();
  assert.equal(await scrims.count(), 1);
  const id = await dialog.getAttribute('id');
  await f.page.waitForFunction(() => !!document.activeElement?.closest('[data-copy-stage]'));

  await button('Change products').press('Enter');
  await picker.answer(3);
  await review.getByText('Blue cap', { exact: true }).waitFor();
  await f.page.waitForFunction(() => document.activeElement?.textContent === 'Change products');
  const again = (await picker.calls())[2];
  assert.deepEqual(again?.options.selectionIds, [{ id: target.id }]);
  assert.deepEqual([again?.scrims, again?.dialogs], [0, 0]);
  assert.equal(await scrims.count(), 1);

  await button('Change products').press('Enter');
  await picker.answer(4, 'fails');
  const failure = dialog.locator('s-banner[tone="warning"]');
  await failure.waitFor();
  await review.getByText('Blue cap', { exact: true }).waitFor();

  await button('Change products').press('Enter');
  await picker.answer(5, []);
  await dialog.getByText('Choose at least one destination product.').waitFor();
  assert.equal(await failure.count(), 0, 'a new try clears the failure');

  await f.page.evaluate(() => {
    delete (window.shopify as { resourcePicker?: unknown }).resourcePicker;
  });
  await button('Choose products').press('Enter');
  await failure.waitFor();
  assert.equal(await dialog.getAttribute('id'), id);
  await f.page.evaluate(() => window.dismissShopifyModal());
  await closed(f.page);
  assert.equal(f.mutations.length, 0);
});

test('a picker that fails on the first press says so, and can be tried again', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  await f.open();
  await press(f.page);
  await picker.answer(1, 'fails');
  const dialog = f.page.locator('s-modal').filter({ has: f.page.locator('.placement-setup-copy') });
  await dialog.getByText('Shopify’s product list couldn’t be opened.').waitFor();
  await dialog.locator('s-button[slot="primary-action"]', { hasText: 'Try again' }).getByRole('button').press('Enter');
  await picker.answer(2, [target]);
  await dialog.locator('.placement-setup-copy__review').getByText('Blue cap', { exact: true }).waitFor();
  assert.equal(await dialog.locator('s-banner').count(), 0);
  assert.equal(f.mutations.length, 0);
});

test('the copy review opened from Products shows uploaded photos, and only an icon for one that can’t be read', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { shopifyModal: true });
  const picker = await pickerDouble(f.page);
  await routeTarget(f.page);
  const uploads = [1, 2, 3].map((n) => `upload_${n}1111111-1111-4111-8111-111111111111`);
  const [front, back, unused] = uploads as [string, string, string];
  const address = (id: string) => `${f.base}/api/admin/products/111/media/${id}`;
  const withPhoto = (value: unknown, id: string) =>
    JSON.parse(JSON.stringify(value).replaceAll('product_111', id).replaceAll(String(product.imageUrl), address(id)));
  const source = withPhoto(f.view(), front);
  const { geometry, labels, selectedSetup } = source.config.draft;
  labels.views.back = 'Back';
  for (const views of [geometry.views, selectedSetup.product.views]) {
    const copy = JSON.parse(JSON.stringify(views[0]).replaceAll(front, back));
    views.push({ ...copy, id: 'back', ...(copy.name && { name: 'Back' }), placements: [] });
  }
  const [image] = selectedSetup.product.images;
  selectedSetup.product.images.push(...[back, unused].map((id) => ({ ...image, id, url: address(id) })));
  await f.page.route('**/api/admin/products/111/config', (route) => route.fulfill({ json: source }));
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [product], nextCursor: null } }),
  );
  let direct = 0;
  await f.page.route('**/api/admin/products/111/media/*', (route) => {
    direct++;
    return route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
  });
  const asked = new Set<string>();
  let unreadable = back;
  await f.page.route('**/api/admin/products/111/media?*', (route) => {
    const ids = (new URL(route.request().url()).searchParams.get('ids') ?? '').split(',');
    for (const id of ids) asked.add(id);
    return route.fulfill({
      json: {
        media: ids.map((id) => ({
          image: { ...image, id, url: address(id) },
          previewUrl: `https://artwork.example.test/${id}.svg`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })),
      },
    });
  });
  await f.page.route('https://artwork.example.test/*.svg', (route) =>
    route.request().url().includes(unreadable)
      ? route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' } })
      : route.fulfill({
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
          contentType: 'image/svg+xml',
          headers: { 'Access-Control-Allow-Origin': '*' },
        }),
  );
  const open = async () => {
    await f.page.goto(`${f.base}/admin/products?locale=en`);
    await f.page.getByRole('checkbox', { name: `Select ${product.title}` }).click();
    await f.page.getByRole('button', { name: 'Copy setup to products' }).click();
    await picker.answer(1, [target]);
    await f.page.locator('.placement-setup-copy__review').waitFor();
  };
  const top = f.page.locator('.placement-setup-copy-review__source-image');
  const view = (name: string) =>
    f.page.locator('.placement-setup-copy-review__view-row').filter({ has: f.page.getByText(name, { exact: true }) });
  const photo = (name: string) => view(name).locator('img[src^="blob:"]');
  const empty = (name: string) => view(name).getByRole('img', { name: 'Source image unavailable' });

  await open();
  await photo('Front').waitFor();
  await empty('Back').waitFor();
  await top.locator('s-thumbnail[src^="blob:"]').waitFor({ state: 'attached' });
  const fits = (element: Element) =>
    element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth;
  assert.equal(await empty('Back').evaluate(fits), true);

  unreadable = front;
  await open();
  await photo('Back').waitFor();
  await empty('Front').waitFor();
  await top.locator('s-icon').waitFor({ state: 'attached' });
  assert.equal(await top.locator('s-thumbnail').count(), 0, 'no broken picture at the top');
  assert.equal(direct, 0, 'an address that needs a session is never asked');
  assert.deepEqual([...asked].sort(), [front, back], 'a photo that the review does not show is not read');
});
