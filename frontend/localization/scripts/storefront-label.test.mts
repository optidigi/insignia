import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const json = async (path: string) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

// The setup page tells the merchant which storefront button to open, so it quotes the button's own label.
for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
  test(`the ${locale} storefront test quotes the theme’s cart review button`, async () => {
    const theme = await json(
      `../../../extensions/insignia-theme/locales/${locale === 'en' ? 'en.default' : locale}.json`,
    );
    const settings = await json(`../src/catalogs/${locale}/settings.json`);
    const label: string = theme.insignia.cart_review.edit_label;
    assert.ok(label);
    assert.ok(settings.storefrontTest.steps.reviewCart.includes(label), settings.storefrontTest.steps.reviewCart);
  });
