import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolvePlacementVariantEditorSelection } from '../../src/placement/placement-variant-editor-selection.mts';

const views = [
  { id: 'front', placementIds: ['chest', 'sleeve'] },
  { id: 'back', placementIds: ['yoke'] },
];
const saved = { viewId: 'back', placementId: null, appearanceKey: 'red' };

test('the editor opens a linked placement, and otherwise restores the variant-photo selection', () => {
  const resolve = resolvePlacementVariantEditorSelection;
  assert.deepEqual(resolve({ views, appearanceKeys: [], saved: null }), {
    viewId: 'front',
    placementId: 'chest',
    appearanceKey: null,
  });
  assert.deepEqual(resolve({ views, appearanceKeys: ['red'], saved }), saved);
  const withMain = [{ ...views[0]!, mainAppearanceKey: 'white' }];
  assert.equal(resolve({ views: withMain, appearanceKeys: ['red', 'white'], saved: null }).appearanceKey, 'white');
  assert.equal(resolve({ views, appearanceKeys: ['red', 'white'], saved: null }).appearanceKey, 'red');
  assert.deepEqual(
    resolve({
      views,
      appearanceKeys: ['red'],
      saved,
      requestedViewId: 'front',
      requestedPlacementId: 'sleeve',
      hasExplicitViewOrPlacement: true,
    }),
    { viewId: 'front', placementId: 'sleeve', appearanceKey: 'red' },
  );
  assert.deepEqual(
    resolve({
      views,
      appearanceKeys: [],
      saved: null,
      requestedPlacementId: 'yoke',
      hasExplicitViewOrPlacement: true,
    }),
    { viewId: 'back', placementId: 'yoke', appearanceKey: null },
  );
});
