import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  initialPlacementWorkspaceState,
  measurementErrorReason,
  placementWorkspaceReducer,
} from '../../src/placement/placement-workflow-state.mts';

const oldImage = 'https://cdn.example/front.jpg?v=1';
const newImage = 'https://cdn.example/front.jpg?v=2';
const started = placementWorkspaceReducer(initialPlacementWorkspaceState, {
  type: 'measurement-started',
  viewId: 'front',
  placementId: null,
  imageUrl: oldImage,
  line: { a: { x: 0.1, y: 0.1 }, b: { x: 0.6, y: 0.1 } },
  distance: '40',
});

test('measurement stays open for the same selection and closes when its view or placement changes', () => {
  const select = (viewId: string, placementId: string | null) =>
    placementWorkspaceReducer(started, { type: 'selection-changed', viewId, placementId });
  assert.equal(select('front', null), started);
  assert.equal(select('back', null).mode.kind, 'idle');
  assert.equal(select('front', 'chest').mode.kind, 'idle');
});

test('a commit for another image than the measured one is fenced and the measurement stays open', () => {
  assert.equal(
    placementWorkspaceReducer(started, { type: 'measurement-committed', viewId: 'front', imageUrl: newImage }),
    started,
  );
});

test('a URL mismatch restarts measuring on the current image without the old line, then reports the error', () => {
  const restarted = placementWorkspaceReducer(started, {
    type: 'measurement-started',
    viewId: 'front',
    placementId: null,
    imageUrl: newImage,
    line: null,
    distance: '',
  });
  const reported = placementWorkspaceReducer(restarted, { type: 'measurement-error', reason: 'points-invalid' });
  assert.equal(reported.mode.kind, 'measuring');
  if (reported.mode.kind !== 'measuring') return;
  assert.equal(reported.mode.imageUrl, newImage);
  assert.equal(reported.mode.line, null);
  assert.equal(reported.mode.error, 'points-invalid');
  assert.equal(
    placementWorkspaceReducer(reported, { type: 'measurement-committed', viewId: 'front', imageUrl: oldImage }),
    reported,
  );
});

test('T1-4: a missing or zero length is reported apart from points that are the same or outside the image', () => {
  for (const length of [Number.NaN, 0, -3])
    assert.equal(measurementErrorReason(length), 'distance-invalid', String(length));
  assert.equal(measurementErrorReason(40), 'points-invalid');
});
