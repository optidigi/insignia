import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blurryPlacements,
  MIN_PRINT_PPI,
  mayPrintBlurry,
  printQualityAnnouncement,
  printQualityNotes,
} from '../src/print-quality.ts';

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

test('says nothing for a vector file', () => {
  assert.equal(mayPrintBlurry(undefined, area), false);
});

test('a size the merchant never measured still notes a tiny image, without naming pixels', () => {
  const noted = (width: number, height: number) =>
    blurryPlacements(
      [{ id: 'chest', method: 'print', size: 0, artworkId: 'art' }],
      [{ id: 'art', name: 'Art', url: '', width: 1, height: 1, pixels: { width, height } }],
      () => ({ name: 'Chest' }) as never,
      () => true,
    ).map(({ canShrink, needed }) => ({ canShrink, needed }));
  assert.deepEqual(noted(40, 40), [{ canShrink: false, needed: undefined }]);
  assert.deepEqual(noted(394, 100), []);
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

test('names the pixels an image of the same shape needs', () => {
  const needed = (pixels: { width: number; height: number }) =>
    blurryPlacements(
      [{ id: 'chest', method: 'print', size: 0, artworkId: 'art' }],
      [{ id: 'art', name: 'Art', url: '', width: 1, height: 1, pixels }],
      () => ({ name: 'Chest', printAreasMm: [area] }) as never,
      () => true,
    )[0]?.needed;
  assert.deepEqual(needed({ width: 100, height: 50 }), { width: 1000, height: 500 });
  // A square fills the height only: 5 inches.
  assert.deepEqual(needed({ width: 60, height: 60 }), { width: 500, height: 500 });
  const odd = needed({ width: 333, height: 217 });
  assert.ok(odd && !mayPrintBlurry(odd, area), 'an image of that size gets no note');
  // Exactly 100 pixels per inch, but just below it in floating point.
  assert.equal(mayPrintBlurry({ width: 279, height: 685 }, { width: 127, height: 173.99 }), false);
  assert.equal(mayPrintBlurry({ width: 279, height: 684 }, { width: 127, height: 173.99 }), true);
});

test('one note per image and advice, with the pixels of its largest size, and none said for a size alone', () => {
  const t = ((key: string, values?: Record<string, string>) =>
    key.endsWith('placementMessage')
      ? `${values?.positionName}: ${values?.message}`
      : values
        ? `${values.width}x${values.height}`
        : key.split('.')[1]) as never;
  const locale = { t, formatLocale: 'en' };
  const at = (name: string, artworkId: string, edge: number | undefined, canShrink = false) => ({
    id: name,
    name,
    artworkId,
    canShrink,
    needed: edge ? { width: edge, height: edge } : undefined,
  });
  assert.deepEqual(
    printQualityNotes(
      [at('Chest', 'a', 400), at('Back', 'a', 900), at('Sleeve', 'b', 500), at('Neck', 'a', undefined)],
      locale,
    ),
    [
      'Chest, Back: printQualityLargerImage 900x900',
      'Sleeve: printQualityLargerImage 500x500',
      'Neck: printQualityLargerImage',
    ],
  );
  const said = (edge: number, canShrink: boolean) =>
    printQualityAnnouncement([at('Chest', 'a', edge, canShrink)], locale);
  assert.equal(said(400, true), said(900, true));
  assert.notEqual(said(400, true), said(400, false));
});
