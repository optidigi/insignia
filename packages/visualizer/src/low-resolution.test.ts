import { expect, it } from 'vitest';
import { lowResolution } from './fit.js';

const cm = (width: number, height: number) => ({ width: width * 10, height: height * 10 });
const px = (width: number, height: number) => ({ width, height });

it.each([
  ['below 72 pixels per inch', px(283, 283), cm(10, 10), px(394, 394)],
  ['72 or more', px(284, 284), cm(10, 10), undefined],
  ['the example of the order page', px(180, 180), cm(10, 10), px(394, 394)],
  ['the example of the Designer', px(180, 180), cm(18, 18), px(709, 709)],
  ['a tiny image on a tiny print', px(60, 60), cm(1, 1), undefined],
  // 20 x 10 cm: a wide image is judged on its width, a tall one on its height.
  ['landscape, too small', px(566, 100), cm(20, 10), px(788, 140)],
  ['landscape, enough', px(567, 100), cm(20, 10), undefined],
  ['portrait, too small', px(100, 283), cm(20, 10), px(140, 394)],
  ['portrait, enough', px(100, 284), cm(20, 10), undefined],
  // A phone photo of 400 x 300 that is shown upright is stored as 300 x 400.
  ['a photo as it is stored', px(400, 300), cm(10, 20), undefined],
  ['the same photo turned upright', px(300, 400), cm(10, 20), undefined],
  ['a photo as it is stored, on a wide print', px(400, 300), cm(20, 10), undefined],
  ['the same photo turned upright, on a taller print', px(300, 400), cm(20, 15), px(443, 591)],
  ['a size the merchant never measured', px(40, 40), undefined, undefined],
  ['a file whose pixels are not known', undefined, cm(10, 10), undefined],
])('%s', (_name, pixels, area, needed) => {
  expect(lowResolution(pixels, area)).toEqual(needed);
  // Who follows the advice gets no label.
  if (needed) expect(lowResolution(needed, area)).toBeUndefined();
});

it('is not thrown off by rounding', () => {
  // Exactly 72 and 100 pixels per inch, but just below them in floating point.
  expect(lowResolution(px(360, 720), { width: 127, height: 254 })).toBeUndefined();
  expect(lowResolution(px(50, 100), { width: 127, height: 254 })).toEqual(px(500, 1000));
});
