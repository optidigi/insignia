import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  outlineIssues,
  type PlacementPublicationIssue,
  placementPublicationIssues,
} from '../../src/islands/selected-product-publication.ts';
import { removedPhotoIssues } from '../../src/islands/selected-product-view.ts';
import type { PlacementProduct } from '../../src/placement/placement-workflow-model.mts';
import type { ConfigView } from '../../src/shared/admin-view.ts';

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
const found = (value: PlacementProduct, others: PlacementPublicationIssue[] = [], live: string[] = []) =>
  Object.fromEntries(
    [...outlineIssues(value, [...placementPublicationIssues(value, 'USD'), ...others], new Set(live))].map(
      ([id, { issue, broken }]) => [id, [issue.reason, broken]],
    ),
  );

test('a step not taken yet is named without a warning, and a finished setup says nothing', () => {
  assert.deepEqual(found(product()), { new: ['method-required', false] });
  const copied = product();
  copied.views[1] = { ...copied.views[1]!, imageUrl: '', needsAlignmentReview: true };
  assert.deepEqual(found(copied).back, ['image-required', false]);
  // Its first image: nothing worked there before.
  copied.views[1] = { ...copied.views[1]!, imageUrl: 'https://cdn.example.test/front.png' };
  assert.deepEqual(found(copied, [], ['front']).back, ['alignment-review', false]);
});

test('a removed photo, a deleted method and a changed image of a live view are warnings', () => {
  const unavailable = removedPhotoIssues(
    { product: { images: [], imagesTruncated: false } as unknown as ConfigView['product'] },
    product(),
  );
  const deleted = { key: 'methods.print.review', reason: 'method-review-required' } as const;
  assert.deepEqual(found(product(), [...unavailable, deleted]), {
    front: ['image-unavailable', true],
    back: ['image-unavailable', true],
    done: ['method-review-required', true],
    new: ['method-required', false],
  });
  const changed = product();
  changed.views[0]!.needsAlignmentReview = true;
  assert.deepEqual(found(changed, [], ['front']).front, ['alignment-review', true]);
  // What broke comes before what is still to do.
  assert.deepEqual(found(changed, unavailable).front, ['image-unavailable', true]);
});

test('an appearance whose unchecked photo is gone from Shopify gets two problems, each with its own key', () => {
  const base = product();
  const assigned: PlacementProduct = {
    ...base,
    images: [...base.images, { id: 'red', url: 'https://cdn.example.test/red.png', width: 100, height: 100, alt: '' }],
    variantPhotos: {
      options: [{ id: 'colour', name: 'Colour', values: [{ id: 'Red', label: 'Red' }] }],
      variants: [{ id: 'gid://shopify/ProductVariant/1', optionValues: { colour: 'Red' } }],
      groupingOptionIds: ['colour'],
      assignments: [{ groupKey: '[["colour","Red"]]', viewId: 'front', imageId: 'red', needsAlignmentReview: true }],
    },
  };
  const gone = { product: { images: [], imagesTruncated: false } as unknown as ConfigView['product'] };
  const issues = [...placementPublicationIssues(assigned, 'USD'), ...removedPhotoIssues(gone, assigned)].filter(
    (issue) => issue.groupKey && issue.viewId === 'front',
  );
  assert.deepEqual(
    issues.map((issue) => issue.reason),
    ['variant-alignment-review', 'image-unavailable'],
  );
  assert.equal(new Set(issues.map((issue) => issue.key)).size, 2);
});
