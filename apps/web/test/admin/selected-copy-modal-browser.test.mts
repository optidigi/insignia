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
/** Nothing in the way of the page: no dialog of ours and no host backdrop. */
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

// Synthetic Shopify host protocol around the actual built Copy actions; not native pointer qualification.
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
  // The first error is still there right after the press, so wait for the second read itself.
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

// Only the host promise/callback timing is synthetic: the selected editor and
// s-modal implementation are the actual built entry and pinned Polaris bytes.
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

    // A stale host callback must not close a new picker session.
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

  // A quick second press opens one picker; cancelling it opens nothing.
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

  // Opened again with the earlier choice, once this dialog is gone; cancelling keeps that choice and the focus.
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

  // Without a picker the dialog stays, and says so.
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
