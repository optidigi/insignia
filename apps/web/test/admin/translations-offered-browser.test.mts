import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, preferences as stored } from './support/selected-browser.mts';

test('Translations offers only text whose custom wording the storefront can show', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  await f.page.goto(`${f.base}/admin/settings/translations?locale=en`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  await f.page.getByRole('button', { name: 'Recovery messages', exact: true }).click();
  const search = f.page.locator('s-search-field input');
  const fields = f.page.getByRole('textbox', { name: 'English text' });
  await search.fill('Country or currency not supported message');
  await f.page.getByText('Country or currency not supported message', { exact: true }).waitFor();
  assert.equal(await fields.count(), 1);
  await search.fill('buy for a company');
  await fields.waitFor({ state: 'detached' });
  assert.equal(await f.page.getByText('Buying for a company message').count(), 0);
});

test('Translations offers the low resolution and sold out labels, and a save keeps the other own texts', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t);
  const own = {
    'customer:steps.review': { message: 'Check it' },
    'customer:artwork.printQualityPixels': { message: 'Use {{width}} by {{height}} pixels.' },
  };
  const retired = {
    'customer:artwork.printQuality': { message: 'May look rough.' },
    'customer:chrome.allViews': { message: 'Every view' },
  };
  let saved: unknown;
  await f.page.route('**/api/admin/preferences', (route) => {
    const overlays = { en: { locale: 'en', messages: { ...own, ...retired } } };
    if (route.request().method() === 'GET') return route.fulfill({ json: { ...stored, overlays } });
    const command = route.request().postDataJSON();
    saved = command.overlays;
    const preferences = { ...stored, overlays: command.overlays, wordingVersion: '1' };
    return route.fulfill({ json: { kind: 'saved', preferences } });
  });
  await f.page.goto(`${f.base}/admin/settings/translations?locale=en&section=all`);
  await f.page.waitForFunction(() => document.documentElement.dataset.adminReady === 'true');
  const search = f.page.locator('s-search-field input');
  const label = f.page.getByText('Low resolution label', { exact: true });
  await search.fill('sold out');
  await f.page.getByText('Sold out', { exact: true }).first().waitFor();
  await search.fill('low resolution label');
  await label.waitFor();
  await search.fill('low resolution note');
  await f.page.getByText('Low resolution note', { exact: true }).waitFor();
  await label.waitFor({ state: 'detached' });
  const fields = f.page.getByRole('textbox', { name: 'English text' });
  assert.equal(await fields.count(), 1);
  assert.equal(await fields.inputValue(), 'Use {{width}} by {{height}} pixels.');

  await fields.fill('Send {{width}} by {{height}} pixels.');
  await f.page.locator('s-page > s-button[slot="primary-action"]').evaluate((button: HTMLElement) => button.click());
  await f.page.waitForFunction(() => document.body.innerText.includes('Text saved.'));
  assert.deepEqual(saved, {
    en: {
      locale: 'en',
      messages: { ...own, 'customer:artwork.printQualityPixels': { message: 'Send {{width}} by {{height}} pixels.' } },
    },
  });
});
