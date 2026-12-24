import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdminTranslator } from '@insignia/ui-localization/admin';
import {
  addViewsFromImages,
  defaultNamesIn,
  type PlacementProduct,
} from '../../src/placement/placement-workflow-model.mts';

const image = (id: string) => ({ id, url: `https://cdn.example/${id}.png`, width: 800, height: 1000 });
const product = (viewNames: string[]): PlacementProduct =>
  ({
    id: 'gid://shopify/Product/1',
    title: 'Shirt',
    images: [image('a'), image('b'), image('c')],
    methods: [],
    views: viewNames.map((name, index) => ({
      id: `v${index}`,
      name,
      imageUrl: image('a').url,
      imageWidth: 800,
      imageHeight: 1000,
      placements: [],
    })),
  }) as unknown as PlacementProduct;

test('T2-6: new views are named in the merchant language, numbered after the existing views', () => {
  const nl = createAdminTranslator('nl').t('editor:placementWorkflowPreview.defaultNames.view');
  assert.equal(nl, 'Aanzicht');
  const added = addViewsFromImages(
    product(['Voorkant']),
    [
      { imageId: 'b', id: 'new1' },
      { imageId: 'c', id: 'new2' },
    ],
    nl,
  );
  assert.deepEqual(
    added.views.map((view) => view.name),
    ['Voorkant', 'Aanzicht 2', 'Aanzicht 3'],
  );
  const skipped = addViewsFromImages(product(['aanzicht 2']), [{ imageId: 'b', id: 'new' }], nl);
  assert.equal(skipped.views[1]?.name, 'Aanzicht 3', 'a default never repeats an existing name');
  for (const language of ['en', 'de', 'fr', 'es', 'it'])
    assert.ok(createAdminTranslator(language).t('editor:placementWorkflowPreview.defaultNames.view').length > 2);
});

test('T2-6: the publish review finds view and placement names that are still a default, in any language it was made in', () => {
  const value = product(['Aanzicht 2', 'Front', 'View 3']);
  value.views[1]!.placements = [
    { id: 'p1', name: 'Placement 1' },
    { id: 'p2', name: 'Left chest' },
    { id: 'p3', name: 'Decoratieplek 4' },
  ] as never;
  assert.deepEqual(defaultNamesIn(value, ['Aanzicht', 'Decoratieplek']), [
    'Aanzicht 2',
    'View 3',
    'Placement 1',
    'Decoratieplek 4',
  ]);
  assert.deepEqual(defaultNamesIn(product(['Front', 'Back', 'Viewfinder 2']), ['View', 'Placement']), []);
  // Shoppers don't see the name of an only view; its placements they do.
  const single = product(['View 1']);
  single.views[0]!.placements = [{ id: 'p1', name: 'Placement 1' }] as never;
  assert.deepEqual(defaultNamesIn(single, ['View', 'Placement']), ['Placement 1']);
});
