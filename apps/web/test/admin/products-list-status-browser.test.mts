import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, product } from './support/selected-browser.mts';

// Built Products list with real Polaris (pre-resubmission testing, T2-3, T3b-3 and T4-6).
const free = {
  status: 'active',
  observedAt: '2026-12-20T10:00:00.000Z',
  trialEndsAt: null,
  currentCycle: null,
  scheduledCancellation: false,
  pendingChange: false,
  newActionsAllowed: true,
  plan: { name: 'Insignia Free', monthlyAmount: '0.00' },
  freeProductId: '300',
  freeProductDeleted: false,
  standardPrice: null,
  recurringPrice: null,
  developmentTerms: false,
  managementUrl: null,
};
const published = { state: 'published', methods: ['Embroidery', 'Screen printing'], locations: ['Left chest'] };

test('the Products list marks the Free product and products shoppers cannot see in Shopify, and fits a phone', {
  timeout: 40000,
}, async (t) => {
  const f = await fixture(t, { billing: {} });
  await f.page.route('**/api/admin/billing', (route) => route.fulfill({ json: free }));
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
          { ...product, id: 'gid://shopify/Product/302', title: 'Old cap', status: 'ARCHIVED' },
        ],
        nextCursor: null,
      },
    }),
  );
  await f.page.goto(`${f.base}/admin/products?locale=en`);
  const row = (title: string) => f.page.locator('#admin-route-content tbody tr').filter({ hasText: title });
  await row('Draft polo').waitFor();
  await row('Heavyweight').locator('s-badge', { hasText: 'Free product' }).waitFor();
  assert.equal(await f.page.locator('s-badge', { hasText: 'Free product' }).count(), 1, 'only the chosen product');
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
  for (const width of [390, 320]) {
    await f.page.setViewportSize({ width, height: 900 });
    assert.ok(
      await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `the Products list with a selection fits a ${width}px viewport`,
    );
  }
});
