import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlacement } from '../../src/placement/placement-workflow-model.mts';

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
