import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blurryPlacements, MIN_PRINT_PPI, mayPrintBlurry } from '../src/print-quality.ts';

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

test('says whether the method offers a size that prints this image smaller', () => {
  const canShrink = (
    size: number,
    printAreasMm: { width: number; height: number }[],
    offered = (_size: number) => true,
  ) =>
    blurryPlacements(
      [{ id: 'chest', method: 'print', size, artworkId: 'art' }],
      [{ id: 'art', name: 'Art', url: '', width: 1, height: 1, pixels: { width: 100, height: 100 } }],
      () => ({ name: 'Chest', printAreasMm }) as never,
      (_position, index) => offered(index),
    ).map((placement) => placement.canShrink);
  const small = { width: 100, height: 100 };
  const large = { width: 200, height: 200 };
  assert.deepEqual(canShrink(0, [large]), [false], 'one size');
  assert.deepEqual(canShrink(0, [small, large]), [false], 'the smallest size');
  assert.deepEqual(canShrink(1, [small, large]), [true]);
  assert.deepEqual(canShrink(0, [large, small]), [true], 'sizes in any order');
  assert.deepEqual(
    canShrink(1, [small, large], (size) => size === 1),
    [false],
    'a size this method lacks',
  );
  // A square image fills only the width of either: the lower box does not print it smaller.
  assert.deepEqual(canShrink(0, [{ width: 100, height: 300 }, small]), [false]);
});
