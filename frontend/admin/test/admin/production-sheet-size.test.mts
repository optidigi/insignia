import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PurchaseListViewSchema } from '@insignia/contracts';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { createRichPurchasePreviewFixtures } from '../../examples/admin/support/purchase-preview-fixtures.mts';
import {
  lowResolutionPixels,
  productionArtworkSize,
  productionSheetIdentity,
} from '../../src/shared/production-sheet.ts';

test('the production sheet names the size to print in centimetres, to the millimetre, in the reader’s format', () => {
  const size = (width: number, height: number, ratio: number | undefined, locale: 'en' | 'nl' | 'de') =>
    productionArtworkSize({ physicalMm: { width, height } }, ratio, createAdminTranslator(locale));
  assert.equal(size(107.221, 107.221, 1, 'nl'), '10,7 × 10,7 cm');
  assert.equal(size(107.5, 80, 2, 'en'), '10.8 × 5.4 cm', 'the artwork keeps its shape inside the print area');
  assert.equal(size(12344, 100, 0.5, 'de'), '5 × 10 cm');
  assert.equal(size(1000, 1000, 1, 'en'), '100 × 100 cm');
  assert.equal(size(100, 100, undefined, 'en'), null, 'no artwork, no size');
  assert.equal(productionArtworkSize({}, 1, createAdminTranslator('en')), null, 'a photo that was not measured');
});

test('an image that is too small for its printed size gets its pixels and the pixels for a sharp print', () => {
  const pixels = (edge: number, step: object, locale: 'en' | 'de' = 'en') =>
    lowResolutionPixels(step, { width: edge, height: edge }, createAdminTranslator(locale));
  const measured = { physicalMm: { width: 100, height: 100 } };
  assert.equal(pixels(180, measured), '180 × 180 px. For a sharp print: at least 394 × 394 px.');
  assert.equal(pixels(284, measured), null);
  assert.equal(pixels(180, {}), null, 'a photo that was not measured');
  assert.equal(lowResolutionPixels(measured, undefined, createAdminTranslator('en')), null, 'a vector file');
  assert.match(pixels(180, { physicalMm: { width: 300, height: 300 } }, 'de') ?? '', /1\.182 × 1\.182 px/);
});

test('pixels that only one of two servers sends never make a sheet out of date', () => {
  const list = PurchaseListViewSchema.parse(createRichPurchasePreviewFixtures()['/api/purchases/v1']);
  const order = list.items.find(({ groups }) => groups[0]?.placements[0]?.currentAssetId);
  assert.ok(order);
  const newer = structuredClone(order);
  for (const placement of newer.groups.flatMap(({ placements }) => placements))
    placement.pixels = { width: 180, height: 180 };
  assert.equal(productionSheetIdentity(newer), productionSheetIdentity(order));
});
