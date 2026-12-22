import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishIssueStep } from '../../src/islands/publish-issue-step.ts';
import type { PlacementPublicationIssue } from '../../src/islands/selected-product-publication.ts';

const step = (key: string, reason: PlacementPublicationIssue['reason'], groupKey?: string) =>
  publishIssueStep({ key, reason, viewId: 'front', ...(groupKey && { groupKey }) });

test('a publish problem leads to the step that solves it', () => {
  assert.equal(step('views.front.imageUrl', 'image-required'), 'choose-image');
  assert.equal(step('views.front.calibration', 'production-dimensions-required'), 'measure-image');
  assert.equal(step('views.front.placements', 'placement-required'), 'add-placement');
  assert.equal(step('placements.chest.methods', 'method-required'), 'choose-methods');
  assert.equal(step('placements.chest.name', 'placement-name-required'), 'field');
});

test('a problem with one variant photo leads to that photo, not to the main image', () => {
  assert.equal(step('variantPhotos.front.red', 'variant-image-required', 'red'), 'choose-variant-image');
  assert.equal(step('variantPhotos.front.red', 'variant-alignment-review', 'red'), 'check-variant-alignment');
});
