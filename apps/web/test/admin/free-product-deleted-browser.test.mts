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
