import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './support/selected-browser.mts';

test('Translations offers only text whose custom wording the storefront can show', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.goto(`${f.base}/admin/settings/translations?locale=en`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await f.page.getByRole('button', { name: 'Recovery messages', exact: true }).click();
  const search = f.page.locator('s-search-field input');
  const fields = f.page.getByRole('textbox', { name: 'English text' });
  // The Designer shows this one with the shop's wording, when a quote or Add to cart is refused.
  await search.fill('Country or currency not supported message');
  await f.page.getByText('Country or currency not supported message', { exact: true }).waitFor();
  assert.equal(await fields.count(), 1);
  // A company buyer is refused before the storefront reads the shop's wording.
  await search.fill('buy for a company');
  await fields.waitFor({ state: 'detached' });
  assert.equal(await f.page.getByText('Buying for a company message').count(), 0);
});
