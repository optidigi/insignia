import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Home's guide tells the merchant which button to choose, so it quotes the button's own label.
for (const locale of ['en', 'nl', 'de', 'fr', 'es', 'it'])
  test(`the ${locale} guide quotes the Preview in store button`, async () => {
    const [products, home] = await Promise.all(
      ['products', 'home'].map(async (name) =>
        JSON.parse(await readFile(new URL(`../src/catalogs/${locale}/${name}.json`, import.meta.url), 'utf8')),
      ),
    );
    const label: string = products.actions.previewInStore;
    assert.ok(label);
    assert.ok(home.guidance.test.description.includes(label));
  });
