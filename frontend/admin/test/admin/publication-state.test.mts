import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  continuedRefusalAfter,
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationSettledFailure,
  isMerchantPublicationStopped,
  publicationNotice,
} from '../../src/islands/publication-state.ts';
import { adminRequestPolicy } from '../../src/shared/admin-request-policy.ts';
import type { PublicationState } from '../../src/shared/admin-view.ts';

test('#466: each abandoned-hold state has one classification and one notice', () => {
  const rows: [PublicationState, string, unknown][] = [
    ['ABANDONMENT_RESTORING', 'continuing', { key: 'publicationAbandonmentRestoring', tone: 'info' }],
    ['ABANDONED_RESTORED', 'settled', { key: 'publicationAbandonedRestored', tone: 'warning' }],
    ['HOLD_NEEDS_SUPPORT', 'blocked', { key: 'publicationHoldNeedsSupport', tone: 'critical' }],
    // The existing review states stay in the write-state banner.
    ['OPERATOR_HOLD', 'blocked', null],
    ['FAILED', 'settled', null],
    ['ACTIVE', 'none', null],
  ];
  for (const [state, kind, notice] of rows) {
    const classified = isMerchantPublicationContinuing(state)
      ? 'continuing'
      : isMerchantPublicationOperatorBlocked(state)
        ? 'blocked'
        : isMerchantPublicationSettledFailure(state)
          ? 'settled'
          : 'none';
    assert.equal(classified, kind, state);
    assert.deepEqual(publicationNotice({ state }), notice, state);
  }
});

test('an undone take-off has its own texts; what only support can solve keeps the common one', () => {
  assert.deepEqual(publicationNotice({ state: 'ABANDONMENT_RESTORING', takingOff: true }), {
    key: 'takeOff.restoring',
    tone: 'info',
  });
  assert.deepEqual(publicationNotice({ state: 'ABANDONED_RESTORED', takingOff: true }), {
    key: 'takeOff.undone',
    tone: 'warning',
  });
  assert.deepEqual(publicationNotice({ state: 'ABANDONED_RESTORED', takingOff: true, stillCustomizable: true }), {
    key: 'takeOff.undoneCustomizable',
    tone: 'warning',
  });
  assert.deepEqual(
    publicationNotice({ state: 'HOLD_NEEDS_SUPPORT', takingOff: true }),
    publicationNotice({ state: 'HOLD_NEEDS_SUPPORT' }),
  );
  assert.equal(publicationNotice({ state: 'ACTIVE', takingOff: true }), null);
});

const publication = {
  state: 'ACTIVATED_RESTORATION_PENDING' as PublicationState,
  quiet: true,
  requestKey: 'original:publish',
  sourceDraftVersion: '2',
  revisionId: 'revision',
  reason: null,
  requiresAllChannelHold: null,
  functionReadiness: null,
};
test('#1161: only a continuing publish that is quiet, names its request and is not being restored has stopped', () => {
  assert.equal(isMerchantPublicationStopped(publication), true);
  for (const changed of [
    { quiet: false },
    { quiet: undefined },
    { requestKey: null },
    { sourceDraftVersion: null },
    ...(
      ['DRAFT', 'ACTIVE', 'FAILED', 'CONFLICT', 'OPERATOR_HOLD', 'RESTORATION_CONFLICT', 'HOLD_NEEDS_SUPPORT'] as const
    ).map((state) => ({ state })),
    { state: 'ABANDONMENT_RESTORING' as const },
    { state: 'ABANDONED_RESTORED' as const },
  ])
    assert.equal(isMerchantPublicationStopped({ ...publication, ...changed }), false, JSON.stringify(changed));
});

test('#1161: a refused Continue is shown until its publish ends, is restored or runs again', () => {
  const after = (refusal: 'refused' | 'quiet', state: PublicationState, quiet: boolean, support = false) =>
    continuedRefusalAfter(refusal, { ...publication, state, quiet }, support);
  const stoppedAt = 'ACTIVATED_RESTORATION_PENDING';
  assert.equal(after('refused', stoppedAt, true), 'quiet');
  assert.equal(after('quiet', stoppedAt, true), 'quiet');
  assert.equal(after('refused', stoppedAt, false), 'refused', "the last steps are the refused request's own");
  assert.equal(after('quiet', stoppedAt, false), null, 'another tab runs it again');
  for (const refusal of ['refused', 'quiet'] as const) {
    for (const state of ['ABANDONMENT_RESTORING', 'ABANDONED_RESTORED', 'ACTIVE', 'FAILED', 'OPERATOR_HOLD'] as const)
      assert.equal(after(refusal, state, true), null, state);
    for (const state of [stoppedAt, 'ABANDONMENT_RESTORING', 'ABANDONED_RESTORED'] as const)
      assert.equal(after(refusal, state, false, true), refusal, `support: ${state}`);
    for (const state of ['ACTIVE', 'FAILED', 'OPERATOR_HOLD'] as const)
      assert.equal(after(refusal, state, false, true), null, `support: ${state}`);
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
