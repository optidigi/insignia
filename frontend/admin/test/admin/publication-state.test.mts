import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationSettledFailure,
  isMerchantPublicationStopped,
  publicationNotice,
} from '../../src/islands/publication-state.ts';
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
    assert.deepEqual(publicationNotice(state), notice, state);
  }
});

test('#1161: only a continuing publish that is quiet, names its request and is not being restored has stopped', () => {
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
