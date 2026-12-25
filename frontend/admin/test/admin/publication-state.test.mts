import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  continuedRefusalAfter,
  isMerchantPublicationStopped,
  publicationNotice,
} from '../../src/islands/publication-state.ts';
import { adminRequestPolicy } from '../../src/shared/admin-request-policy.ts';
import type { PublicationState } from '../../src/shared/admin-view.ts';

test('a publish or take-off that ended says so, and what it was', () => {
  assert.equal(publicationNotice({ state: 'FAILED' }), 'publicationEnded');
  assert.equal(publicationNotice({ state: 'FAILED', takingOff: true }), 'takeOff.ended');
  assert.equal(publicationNotice({ state: 'CONFLICT', takingOff: true }), 'publicationFieldsChanged');
  for (const state of ['DRAFT', 'ACTIVE', 'REMOTE_PENDING', 'ACTIVATION_WAITING_RELEASE'] as const)
    assert.equal(publicationNotice({ state }), null, state);
});

const publication = {
  state: 'REMOTE_PENDING' as PublicationState,
  quiet: true,
  requestKey: 'original:publish',
  sourceDraftVersion: '2',
  revisionId: 'revision',
  reason: null,
  functionReadiness: null,
};
test('#1161: only a continuing publish that is quiet and names its request has stopped', () => {
  assert.equal(isMerchantPublicationStopped(publication), true);
  for (const changed of [
    { quiet: false },
    { quiet: undefined },
    { requestKey: null },
    { sourceDraftVersion: null },
    ...(['DRAFT', 'ACTIVE', 'FAILED', 'CONFLICT'] as const).map((state) => ({ state })),
  ])
    assert.equal(isMerchantPublicationStopped({ ...publication, ...changed }), false, JSON.stringify(changed));
});

test('#1161: a refused Continue is shown until its publish ends or runs again', () => {
  const after = (refusal: 'refused' | 'quiet', state: PublicationState, quiet: boolean, support = false) =>
    continuedRefusalAfter(refusal, { ...publication, state, quiet }, support);
  const stoppedAt = 'REMOTE_PENDING';
  assert.equal(after('refused', stoppedAt, true), 'quiet');
  assert.equal(after('quiet', stoppedAt, true), 'quiet');
  assert.equal(after('refused', stoppedAt, false), 'refused', "the last steps are the refused request's own");
  assert.equal(after('quiet', stoppedAt, false), null, 'another tab runs it again');
  for (const refusal of ['refused', 'quiet'] as const) {
    for (const state of ['ACTIVE', 'FAILED', 'CONFLICT'] as const)
      assert.equal(after(refusal, state, true), null, state);
    for (const state of [stoppedAt, 'FAILED', 'CONFLICT'] as const)
      assert.equal(after(refusal, state, false, true), refusal, `support: ${state}`);
    assert.equal(after(refusal, 'ACTIVE', false, true), null);
  }
});

test('taking customization off gets the time of a publish, because it is one', () => {
  const policy = (action: string) =>
    adminRequestPolicy('/api/admin/products/111/config', { method: 'POST', body: JSON.stringify({ action }) });
  assert.deepEqual(policy('take-off'), policy('publish'));
  assert.ok(policy('remove').timeoutMs < policy('take-off').timeoutMs);
});

test('saving a method gets the time of a publish: its new price goes live in every product at once', () => {
  const policy = (path: string, method: string) => adminRequestPolicy(path, { method, body: '{}' });
  const method = '/api/admin/methods/cc756ade-f50a-4f5c-94b7-fd320a7a75e6';
  assert.equal(policy(method, 'PUT').timeoutMs, 95_000);
  for (const [path, verb] of [
    [method, 'DELETE'],
    [`${method}?view=live-prices`, 'GET'],
    ['/api/admin/methods', 'POST'],
  ] as const)
    assert.equal(policy(path, verb).timeoutMs, 10_000);
});
