import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, product } from './support/selected-browser.mts';

test('leaving while a setup is being copied asks first', { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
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
  const asked = f.page.waitForEvent('dialog', { timeout: 5000 });
  await f.page.evaluate(() => setTimeout(() => location.assign('/live')));
  const question = await asked;
  assert.equal(question.type(), 'beforeunload');
  await question.dismiss();
  assert.equal(await dialog.count(), 1);
});
