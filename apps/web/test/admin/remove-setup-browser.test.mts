import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { draft, editName, fixture, product } from './support/selected-browser.mts';

const effect =
  'Its views, placements, prices and uploaded photos are removed. You can’t undo this. The product stays in Shopify.';
const orders = 'Orders you’ve already received keep their design, production sheet and downloads.';
const live =
  'Customization is live or still being published for this product. Take customization off first, then remove the setup.';
const dialog = (page: Page) => page.locator('s-modal').filter({ hasText: 'Remove the setup for' });
const confirm = (page: Page) => dialog(page).locator('s-button[slot="primary-action"]');

test('the Products list removes the setup of a product that isn’t live, and sends a live one to its page', {
  timeout: 45_000,
}, async (t) => {
  const f = await fixture(t, { billing: { freeProductId: '111' } });
  const second = {
    ...product,
    id: 'gid://shopify/Product/222',
    title: 'Live hoodie',
    configurationSummary: { state: 'published', methods: ['Printing'], locations: ['Chest'] },
  };
  let products: object[] = [product, second];
  await f.page.route('**/api/admin/products?*', (route) => route.fulfill({ json: { products, nextCursor: null } }));
  const sent: unknown[] = [];
  let status = 503;
  await f.page.route('**/api/admin/products/111/config', (route) => {
    sent.push(route.request().postDataJSON());
    if (status === 200) products = [second];
    return route.fulfill({ status, json: status === 200 ? { removed: true } : { error: 'Refused' } });
  });
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const select = (title: string) => f.page.getByRole('checkbox', { name: `Select ${title}`, exact: true });
  const remove = f.page.getByRole('button', { name: 'Remove setup', exact: true }).first();

  await select('Live hoodie').check();
  await remove.click();
  await dialog(f.page).getByText(live, { exact: true }).waitFor();
  assert.equal(await confirm(f.page).getAttribute('href'), '/admin/products/222/config');
  await dialog(f.page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog(f.page).waitFor({ state: 'detached' });

  await select(product.title).check();
  await remove.waitFor({ state: 'detached' }); // One product at a time.
  await select('Live hoodie').uncheck();
  await remove.click();
  for (const text of [effect, orders, 'This product stays your Free product until you choose another one.'])
    await dialog(f.page).getByText(text, { exact: true }).waitFor();
  assert.equal(sent.length, 0, 'nothing before the merchant confirms');
  await confirm(f.page).click();
  await dialog(f.page).getByText('The setup couldn’t be removed. Try again.', { exact: true }).waitFor();
  // Published in another tab meanwhile.
  status = 409;
  await confirm(f.page).click();
  await dialog(f.page).getByText(live, { exact: true }).waitFor();
  await dialog(f.page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog(f.page).waitFor({ state: 'detached' });

  status = 200;
  await remove.click();
  await confirm(f.page).click();
  await dialog(f.page).waitFor({ state: 'detached' });
  await f.page.getByRole('link', { name: product.title, exact: true }).waitFor({ state: 'detached' });
  await f.page.getByRole('link', { name: 'Live hoodie', exact: true }).waitFor();
  assert.deepEqual(sent, Array(3).fill({ action: 'remove' }));
});

test('the editor removes a setup that isn’t live and leaves for the Products list, unsaved edits included', {
  timeout: 45_000,
}, async (t) => {
  const f = await fixture(t);
  const sent: unknown[] = [];
  await f.page.route('**/api/admin/products/111/config', (route) => {
    const body = route.request().postDataJSON();
    if (body?.action !== 'remove') return route.fallback();
    sent.push(body);
    return route.fulfill({ json: { removed: true } });
  });
  const asked: string[] = [];
  f.page.on('dialog', (leave) => {
    asked.push(leave.type());
    void leave.accept();
  });
  await f.open();
  await editName(f.page, 'Unsaved name');
  const item = f.page.locator('#placement-page-actions s-button').filter({ hasText: /^Remove setup$/ });
  await item.evaluate((button: HTMLElement) => button.click());
  await dialog(f.page).getByText(effect, { exact: true }).waitFor();
  await confirm(f.page).evaluate((button: HTMLElement) => button.click());
  await f.page.waitForURL((url) => url.pathname === '/admin/products');
  assert.deepEqual(sent, [{ action: 'remove' }]);
  assert.deepEqual(asked, [], 'no question about unsaved changes after this one');
});

test('the editor offers no removal without a saved setup or without edit rights', { timeout: 45_000 }, async (t) => {
  for (const scenario of [{ absent: true }, { readOnly: true }]) {
    const f = await fixture(t, { ...scenario, initialDraft: draft });
    await f.page.goto(`${f.base}/admin/products/111/config?locale=en`);
    await f.page.locator('[data-placement-editor]').waitFor();
    assert.equal(await f.page.getByText('Remove setup', { exact: true }).count(), 0);
  }
});
