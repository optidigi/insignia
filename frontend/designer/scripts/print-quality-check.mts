import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blurryPlacements, printQualityAnnouncement, printQualityNotes } from '../src/print-quality.ts';

test('each placement is judged at its own size, and only where that size and the pixels are known', () => {
  const areas: Record<string, object> = {
    sleeve: { printAreasMm: [{ width: 50, height: 50 }] },
    chest: {
      printAreasMm: [
        { width: 50, height: 50 },
        { width: 100, height: 100 },
      ],
    },
    back: { printAreasMm: [{ width: 300, height: 400 }] },
    unmeasured: {},
  };
  const noted = (pixels?: { width: number; height: number }) =>
    blurryPlacements(
      Object.keys(areas).map((id) => ({ id, method: 'print', size: id === 'chest' ? 1 : 0, artworkId: 'art' })),
      [{ id: 'art', name: 'Art', url: '', width: 1, height: 1, ...(pixels && { pixels }) }],
      (id) => ({ name: id, ...areas[id] }) as never,
    ).map(({ id, needed }) => `${id} ${needed.width}x${needed.height}`);
  // The rule itself is tested with `lowResolution`, which the merchant's order page uses too.
  assert.deepEqual(noted({ width: 283, height: 283 }), ['chest 394x394', 'back 1182x1182']);
  assert.deepEqual(noted({ width: 284, height: 284 }), ['back 1182x1182']);
  assert.deepEqual(noted({ width: 20, height: 20 }).length, 3, 'nothing where the photo was not measured');
  assert.deepEqual(noted(), [], 'a vector file');
});

test('one note per image, with the pixels of its largest size, and each placement said with its own', () => {
  const t = ((key: string, values?: Record<string, string>) =>
    key.endsWith('placementMessage')
      ? `${values?.positionName}: ${values?.message}`
      : values
        ? `${values.width}x${values.height}`
        : 'Low resolution') as never;
  const locale = { t, formatLocale: 'en' };
  const at = (name: string, artworkId: string, edge: number) => ({
    id: name,
    name,
    artworkId,
    needed: { width: edge, height: edge },
  });
  const blurry = [at('Chest', 'a', 400), at('Back', 'a', 1200), at('Sleeve', 'b', 500)];
  assert.deepEqual(printQualityNotes(blurry, locale), ['Chest, Back: 1,200x1,200', 'Sleeve: 500x500']);
  const said = (chest: number) =>
    printQualityAnnouncement([at('Chest', 'a', chest), at('Back', 'a', 1200), at('Sleeve', 'b', 500)], locale);
  assert.equal(said(400), 'Low resolution. Chest: 400x400 Back: 1,200x1,200 Sleeve: 500x500');
  assert.notEqual(said(400), said(700), 'a change under the largest size is said too');
  assert.equal(printQualityAnnouncement([], locale), '');
});
