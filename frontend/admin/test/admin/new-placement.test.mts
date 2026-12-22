import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addPlacement,
  copyPlacementToView,
  type PlacementProduct,
  withView,
} from '../../src/placement/placement-workflow-model.mts';

test('a new placement never lies exactly on an earlier one, and stays on the photo', () => {
  let view = addPlacement(
    { id: 'front', name: 'Front', imageUrl: 'front.png', imageWidth: 100, imageHeight: 100, placements: [] },
    'Chest',
    'p0',
    'Standard',
  );
  assert.deepEqual(view.placements[0]?.rect, { centerX: 0.5, centerY: 0.4, width: 0.24, height: 0.28 });
  for (let index = 1; index < 9; index += 1) view = addPlacement(view, `Placement ${index}`, `p${index}`, 'Standard');
  assert.equal(new Set(view.placements.map(({ rect }) => `${rect.centerX}:${rect.centerY}`)).size, 9);
  for (const { rect } of view.placements)
    assert.ok(rect.centerX + rect.width / 2 <= 1 && rect.centerY + rect.height / 2 <= 1);

  // Once the first one is moved, its place is free again.
  view = { ...view, placements: [{ ...view.placements[0]!, rect: { ...view.placements[0]!.rect, centerX: 0.3 } }] };
  assert.deepEqual(addPlacement(view, 'Back', 'next', 'Standard').placements[1]?.rect.centerX, 0.5);
});

test('a view’s first placement, new or copied, asks again whether its variant photos are aligned', () => {
  const view = (id: string) => ({
    id,
    name: id,
    imageUrl: `${id}.png`,
    imageWidth: 100,
    imageHeight: 100,
    placements: [],
  });
  const product: PlacementProduct = {
    id: 'product',
    title: 'Shirt',
    images: [],
    methods: [],
    views: [view('front'), view('back')],
    variantPhotos: {
      options: [],
      variants: [],
      groupingOptionIds: [],
      assignments: ['front', 'back'].map((viewId) => ({
        groupKey: 'red',
        viewId,
        imageId: `red-${viewId}`,
        needsAlignmentReview: false,
      })),
    },
  };
  const flags = (value: PlacementProduct) => value.variantPhotos?.assignments.map((item) => item.needsAlignmentReview);
  const first = withView(product, addPlacement(product.views[0]!, 'Chest', 'chest', 'Standard'));
  assert.deepEqual(flags(first), [true, false]);
  const confirmed: PlacementProduct = { ...first, variantPhotos: product.variantPhotos! };
  assert.deepEqual(flags(withView(confirmed, addPlacement(confirmed.views[0]!, 'Sleeve', 'sleeve', 'Standard'))), [
    false,
    false,
  ]);
  assert.deepEqual(flags(copyPlacementToView(confirmed, 'front', 'chest', 'back', 'copy')), [false, true]);
});
