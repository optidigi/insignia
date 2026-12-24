import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import { productionArtworkSize } from '../../src/shared/production-sheet.ts';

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
