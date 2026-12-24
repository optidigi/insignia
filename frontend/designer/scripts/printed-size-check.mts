import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitSize } from '@insignia/visualizer/geometry';
import { printedSizeText } from '../src/printed-size.ts';

const locale = (formatLocale = 'en') =>
  ({
    formatLocale,
    t: (key: string, values: Record<string, string>) =>
      key === 'customer:artwork.upToSize' ? `Up to ${values.size}` : `${values.dimension} cm`,
  }) as never;
const position = (width: number, height: number, printedSizeKnown: true | undefined = true) =>
  ({ dimensions: [width], printAreasMm: [{ width, height }], printedSizeKnown }) as never;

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
      assert.ok(Math.abs(shown[0] * 10 - sheet.width) <= 2.5 + 1e-6, `${shown[0]} cm, sheet ${sheet.width} mm`);
      assert.ok(Math.abs(shown[1] * 10 - sheet.height) <= 2.5 + 1e-6, `${shown[1]} cm, sheet ${sheet.height} mm`);
    }
});

test('without artwork it is the largest possible size, never rounded up', () => {
  const text = (width: number, height: number) => printedSizeText(position(width, height), 0, undefined, locale());
  assert.equal(text(300, 240), 'Up to 30 × 24 cm');
  assert.equal(text(299.999, 244.9), 'Up to 30 × 24 cm');
});

test('shows nothing unless the real size is known for every photo', () => {
  const art = { width: 300, height: 180 };
  assert.equal(printedSizeText({ dimensions: [100] } as never, 0, art, locale()), '');
  assert.equal(
    printedSizeText({ ...(position(300, 240) as object), printedSizeKnown: undefined } as never, 0, art, locale()),
    '',
  );
});
