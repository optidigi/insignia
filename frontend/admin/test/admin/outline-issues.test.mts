import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  outlineProblems,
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
type Options = { live?: string[]; closed?: string[] };
/** Each marked row with its problems in order: the reason or count, and `!` for a broken one. */
const found = (value: PlacementProduct, others: PlacementPublicationIssue[] = [], { live, closed }: Options = {}) =>
  Object.fromEntries(
    [
      ...outlineProblems(value, [...placementPublicationIssues(value, 'USD'), ...others], {
        isOpen: (id) => !closed?.includes(id),
        liveViewIds: new Set(live),
      }),
    ].map(([id, problems]) => [
      id,
      problems.map(
        (problem) =>
          (problem.broken ? '!' : '') +
          (problem.kind === 'issue'
            ? problem.issue.reason
            : `${problem.kind === 'photos' ? problem.state : 'inside'} ${problem.count}`),
      ),
    ]),
  );
const deleted = { key: 'methods.print.review', reason: 'method-review-required' } as const;

test('a step not taken yet is no fault, and a finished setup or a view without placements gets no mark', () => {
  assert.deepEqual(found(product()), { new: ['method-required'] });
  const copied = product();
  copied.views[1] = { ...copied.views[1]!, imageUrl: '', needsAlignmentReview: true };
  assert.deepEqual(found(copied).back, ['image-required', 'alignment-review']);
  // Its first image: nothing worked there before.
  copied.views[1] = { ...copied.views[1]!, imageUrl: 'https://cdn.example.test/front.png' };
  assert.deepEqual(found(copied, [], { live: ['front'] }).back, ['alignment-review']);
});

test('a removed photo, a deleted method and a changed image of a live view are broken, and come first', () => {
  const unavailable = removedPhotoIssues(
    { product: { images: [], imagesTruncated: false } as unknown as ConfigView['product'] },
    product(),
  );
  assert.deepEqual(found(product(), [...unavailable, deleted]), {
    front: ['!image-unavailable'],
    back: ['!image-unavailable'],
    done: ['!method-review-required'],
    new: ['method-required'],
  });
  const changed = product();
  changed.views[0]!.needsAlignmentReview = true;
  assert.deepEqual(found(changed, [], { live: ['front'] }).front, ['!alignment-review']);
  assert.deepEqual(found(changed, unavailable).front, ['!image-unavailable', 'alignment-review']);
});

test('a closed view says what is inside, each placement once', () => {
  assert.deepEqual(found(product(), [], { closed: ['front', 'back'] }).front, ['inside 1']);
  const both = product();
  both.views[0]!.placements[0]!.name = '';
  assert.deepEqual(found(both, [deleted]).done, ['!method-review-required', 'placement-name-required']);
  assert.deepEqual(found(both, [deleted], { closed: ['front'] }).front, ['!inside 1', 'inside 1']);
});

test('photos of variants are counted at their view, a gone one only as missing', () => {
  const photo = (groupKey: string, reason: PlacementPublicationIssue['reason'], end = '') => ({
    key: `variantPhotos.front.${groupKey}${end}`,
    reason,
    viewId: 'front',
    groupKey,
  });
  const issues = [
    photo('red', 'variant-alignment-review'),
    photo('blue', 'variant-alignment-review'),
    photo('green', 'variant-image-required'),
    photo('grey', 'variant-alignment-review'),
    photo('grey', 'image-unavailable', '.removed'),
  ];
  assert.deepEqual(found(product(), issues).front, ['!missing 1', 'check 2', 'add 1']);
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
