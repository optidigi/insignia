import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, product } from './support/selected-browser.mts';

// #945: the Products list tells a Free merchant when the product they chose was deleted in Shopify.
// The flag is a stored presence fact in the billing view; the browser never asks Shopify itself.
test('the Products list asks a Free merchant to choose again after the chosen product was deleted in Shopify', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  const free = {
    status: 'active',
    observedAt: '2026-12-14T10:00:00.000Z',
    trialEndsAt: null,
    currentCycle: null,
    scheduledCancellation: false,
    pendingChange: false,
    newActionsAllowed: true,
    plan: { name: 'Insignia Free', monthlyAmount: '0.00' },
    freeProductId: '945',
    freeProductDeleted: true,
    standardPrice: null,
    recurringPrice: null,
    developmentTerms: false,
    managementUrl: null,
  };
  await f.page.route('**/api/admin/billing', (route) => route.fulfill({ json: free }));
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({
      json: { products: [{ ...product, id: 'gid://shopify/Product/300', title: 'Plain tee' }], nextCursor: null },
    }),
  );
  const banner = f.page
    .locator('s-banner[tone="info"]')
    .filter({ hasText: 'The product you chose for Free was deleted in Shopify. Choose another product.' });

  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.getByRole('link', { name: 'Plain tee' }).waitFor();
  await banner.waitFor();
  assert.equal(await banner.count(), 1);

  // A chosen product that still exists shows nothing.
  free.freeProductDeleted = false;
  await f.page.reload();
  await f.page.getByRole('link', { name: 'Plain tee' }).waitFor();
  assert.equal(await banner.count(), 0);

  // The copy is translated.
  free.freeProductDeleted = true;
  await f.page.goto(`${f.base}/admin/products?locale=nl`);
  await f.page
    .locator('s-banner[tone="info"]')
    .filter({ hasText: 'Het product dat je voor Free hebt gekozen, is verwijderd in Shopify. Kies een ander product.' })
    .waitFor();
});

// Staging (insignia-free958-1214): a product that is still published, but lost the Free slot to a product that was
// later deleted, must be choosable again from the Products list without editing and republishing it.
test('a published product can be chosen for Free again after the chosen product was deleted in Shopify', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  const free = {
    status: 'active',
    observedAt: '2026-12-14T10:00:00.000Z',
    trialEndsAt: null,
    currentCycle: null,
    scheduledCancellation: false,
    pendingChange: false,
    newActionsAllowed: true,
    plan: { name: 'Insignia Free', monthlyAmount: '0.00' },
    freeProductId: '945',
    freeProductDeleted: true,
    standardPrice: null,
    recurringPrice: null,
    developmentTerms: false,
    managementUrl: null,
  };
  await f.page.route('**/api/admin/billing', (route) => route.fulfill({ json: free }));
  const liquid = {
    ...product,
    id: 'gid://shopify/Product/300',
    title: 'Liquid',
    configurationSummary: { state: 'published', methods: ['Printing'], locations: ['Right chest'] },
  };
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({ json: { products: [liquid], nextCursor: null } }),
  );
  const choices: unknown[] = [];
  await f.page.route('**/api/admin/products/*/config', async (route) => {
    const body = route.request().postDataJSON() as { action?: string } | null;
    if (route.request().method() !== 'POST' || body?.action !== 'choose-free-product') return route.fallback();
    choices.push(body);
    free.freeProductId = '300';
    free.freeProductDeleted = false;
    await route.fulfill({ json: { selected: true } });
  });

  await f.page.setViewportSize({ width: 1280, height: 800 });
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await f.page.getByRole('link', { name: 'Liquid' }).waitFor();
  await f.page
    .locator('s-banner[tone="info"]')
    .filter({ hasText: 'The product you chose for Free was deleted in Shopify.' })
    .waitFor();
  await f.page.getByRole('checkbox', { name: 'Select Liquid', exact: true }).check();
  const choose = f.page.getByRole('button', { name: 'Choose product for Free', exact: true });
  await choose.waitFor({ timeout: 5000 });
  await choose.click();
  await f.page.getByRole('button', { name: 'Use this product', exact: true }).click();
  await f.page.locator('s-banner[tone="success"]').filter({ hasText: 'Free product selected.' }).waitFor();
  assert.deepEqual(choices, [{ action: 'choose-free-product', expectedProductId: '945' }]);
});

test('a failed Free choice can be tried again from the Products list when Billing cannot be read after it', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, {
    billing: { productionTools: false, logoLater: false, freeProductId: '945', freeProductDeleted: true },
  });
  await f.page.route('**/api/admin/products?*', (route) =>
    route.fulfill({
      json: { products: [{ ...product, id: 'gid://shopify/Product/300', title: 'Liquid' }], nextCursor: null },
    }),
  );
  const choices: unknown[] = [];
  let billingFails = false;
  let failedReads = 0;
  await f.page.route('**/api/admin/billing', (route) => {
    if (!billingFails) return route.fallback();
    failedReads++;
    return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  await f.page.route('**/api/admin/products/*/config', (route) => {
    choices.push(route.request().postDataJSON());
    billingFails = true;
    return choices.length === 1
      ? route.fulfill({ status: 503, json: { error: 'Unavailable' } })
      : route.fulfill({ json: { selected: true } });
  });
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  const deleted = f.page
    .locator('s-banner[tone="info"]')
    .filter({ hasText: 'The product you chose for Free was deleted in Shopify.' });
  await deleted.waitFor();
  await f.page.getByRole('checkbox', { name: 'Select Liquid', exact: true }).check();
  const choose = f.page.getByRole('button', { name: 'Choose product for Free', exact: true });
  await choose.click();
  const confirm = f.page.getByRole('button', { name: 'Use this product', exact: true });
  await confirm.click();
  await f.page.locator('s-modal s-banner[tone="critical"]').waitFor();
  while (failedReads === 0) await f.page.waitForTimeout(50);
  await confirm.click({ timeout: 5000 });
  await f.page.locator('s-banner[tone="success"]').filter({ hasText: 'Free product selected.' }).waitFor();
  assert.deepEqual(choices, [
    { action: 'choose-free-product', expectedProductId: '945' },
    { action: 'choose-free-product', expectedProductId: '945' },
  ]);
  // Billing still cannot be read, but the accepted choice is known: nothing asks for it again.
  await f.page.waitForTimeout(300);
  assert.equal(await deleted.count(), 0);
  assert.equal(await choose.count(), 0);
});
