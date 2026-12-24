import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitSize } from '@insignia/visualizer/fit';
import { printedSizeText } from '../src/printed-size.ts';

const locale = (formatLocale = 'en') =>
  ({
    formatLocale,
    t: (key: string, values: Record<string, string>) =>
      key === 'customer:artwork.upToSize' ? `Up to ${values.size}` : `${values.dimension} cm`,
  }) as never;
const position = (width: number, height: number) =>
  ({ dimensions: [width], printAreasMm: [{ width, height }] }) as never;

test('shows the artwork as it is fitted into the area, in half centimetres', () => {
  const text = (width: number, height: number) => printedSizeText(position(300, 240), 0, { width, height }, locale());
  assert.equal(text(300, 180), '30 × 18 cm');
  assert.equal(text(100, 200), '12 × 24 cm', 'a tall image fills the height only');
  assert.equal(text(300, 187), '30 × 18.5 cm');
  assert.equal(printedSizeText(position(125, 125), 0, { width: 1, height: 1 }, locale('de')), '12,5 × 12,5 cm');
});

test('is the size on the production sheet, apart from rounding', () => {
  for (const [width, height] of [
    [300, 240],
    [107.221, 93.4],
    [1203.7, 800.02],
  ] as const)
    for (const ratio of [0.2, 1, 1.283, 5]) {
      const sheet = fitSize({ width, height }, ratio);
      const shown = printedSizeText(position(width, height), 0, { width: ratio * 1000, height: 1000 }, locale())
        .replaceAll(',', '')
        .match(/[\d.]+/g)
        ?.map(Number);
      assert.ok(shown?.[0] !== undefined && shown[1] !== undefined);
      // A side as large as the area is rounded down with it, any other to the nearest half centimetre.
      for (const [side, mm, area] of [
        [shown[0] * 10, sheet.width, width],
        [shown[1] * 10, sheet.height, height],
      ] as const)
        assert.ok(Math.abs(side - mm) <= (area - mm < 2.5 ? 5 : 2.5) + 1e-6, `${side} mm, sheet ${mm} mm`);
    }
});

test('without artwork it is the largest possible size, never rounded up', () => {
  const text = (width: number, height: number) => printedSizeText(position(width, height), 0, undefined, locale());
  assert.equal(text(300, 240), 'Up to 30 × 24 cm');
  assert.equal(text(299.999, 244.9), 'Up to 30 × 24 cm');
});

test('the placed artwork never shows more than "Up to" did, on either side', () => {
  const art = { width: 1000, height: 1000 };
  for (const [area, most, placed] of [
    [position(284, 284), 'Up to 28 × 28 cm', '28 × 28 cm'],
    [position(284, 400), 'Up to 28 × 40 cm', '28 × 28.5 cm'],
    [position(400, 284), 'Up to 40 × 28 cm', '28.5 × 28 cm'],
  ] as const) {
    assert.equal(printedSizeText(area, 0, undefined, locale()), most);
    assert.equal(printedSizeText(area, 0, art, locale()), placed);
  }
});

test('shows nothing unless the real size is known', () => {
  const art = { width: 300, height: 180 };
  assert.equal(printedSizeText({ dimensions: [100] } as never, 0, art, locale()), '');
});

test('an area below half a centimetre shows no size, instead of more than fits', () => {
  const text = (width: number, height: number, art?: { width: number; height: number }) =>
    printedSizeText(position(width, height), 0, art, locale());
  for (const [width, height] of [
    [3, 3],
    [4.9, 4.9],
    [60, 4],
  ] as const) {
    assert.equal(text(width, height), '');
    assert.equal(text(width, height, { width: 1, height: 1 }), '');
  }
  assert.equal(text(5, 5), 'Up to 0.5 × 0.5 cm');
  assert.equal(text(5, 5, { width: 1, height: 1 }), '0.5 × 0.5 cm');
});
