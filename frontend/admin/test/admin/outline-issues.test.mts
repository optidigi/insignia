import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outlineIssues } from '../../src/islands/selected-product-publication.ts';
import type { PlacementProduct } from '../../src/placement/placement-workflow-model.mts';

function product(): PlacementProduct {
  const placement = {
    rect: { centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 },
    widthCm: '',
    heightCm: '',
    sizes: [{ id: 'standard', name: 'Standard', widthPercent: '100', prices: {} }],
    logoLaterAllowed: false,
    customPlacementAllowed: false,
  };
  const view = { imageUrl: 'https://cdn.example.test/front.png', imageWidth: 100, imageHeight: 100 };
  return {
    id: 'shirt',
    title: 'Shirt',
    images: [{ id: 'photo', url: view.imageUrl, width: 100, height: 100, alt: '' }],
    methods: [{ id: 'print', name: 'Print', pricing: 'fixed', amount: '5' }],
    views: [
      {
        ...view,
        id: 'front',
        name: 'Front',
        placements: [
          { ...placement, id: 'done', name: 'Chest', methodIds: ['print'] },
          { ...placement, id: 'new', name: 'Sleeve', methodIds: [] },
        ],
      },
      { ...view, id: 'back', name: 'Back', placements: [] },
    ],
  };
}
const found = (value: PlacementProduct, photos: string[] = [], methods: string[] = []) =>
  Object.fromEntries(
    [...outlineIssues(value, 'USD', { removedPhotoIds: new Set(photos), deletedMethodIds: methods })].map(
      ([id, { issue, broken }]) => [id, [issue.reason, broken]],
    ),
  );

test('a step not taken yet is named without a warning, and a finished setup says nothing', () => {
  assert.deepEqual(found(product()), { new: ['method-required', false] });
  const copied = product();
  copied.views[1] = { ...copied.views[1]!, imageUrl: '', needsAlignmentReview: true };
  assert.deepEqual(found(copied).back, ['image-required', false]);
});

test('a removed photo, a deleted method and a changed image are warnings', () => {
  assert.deepEqual(found(product(), ['photo'], ['print']), {
    front: ['image-unavailable', true],
    back: ['image-unavailable', true],
    done: ['method-review-required', true],
    new: ['method-required', false],
  });
  const changed = product();
  changed.views[0]!.needsAlignmentReview = true;
  assert.deepEqual(found(changed).front, ['alignment-review', true]);
});
