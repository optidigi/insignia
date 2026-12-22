import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN_PRINT_PPI, mayPrintBlurry } from '../src/print-quality.ts';

const area = { width: 254, height: 127 }; // 10 x 5 inches

test('warns below the limit at the printed size, not at it', () => {
  assert.equal(MIN_PRINT_PPI, 100);
  assert.equal(mayPrintBlurry({ width: 1000, height: 500 }, area), false);
  assert.equal(mayPrintBlurry({ width: 999, height: 499 }, area), true);
  assert.equal(mayPrintBlurry({ width: 60, height: 40 }, { width: 235, height: 469 }), true);
});

test('measures the image as it is fitted into the area, not the area', () => {
  // A tall image fills the height only: 500 pixels over 5 inches, however wide the area.
  assert.equal(mayPrintBlurry({ width: 100, height: 500 }, area), false);
  assert.equal(mayPrintBlurry({ width: 2000, height: 400 }, area), false);
  assert.equal(mayPrintBlurry({ width: 100, height: 499 }, area), true);
});

test('says nothing for a vector file or an area without a physical size', () => {
  assert.equal(mayPrintBlurry(undefined, area), false);
  assert.equal(mayPrintBlurry({ width: 1, height: 1 }, undefined), false);
});
