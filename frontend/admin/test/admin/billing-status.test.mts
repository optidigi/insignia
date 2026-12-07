import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billingStatus } from '../../src/shared/billing-status.ts';

const cycle = { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-31T00:00:00Z' };
const base = { scheduledCancellation: false, trialEndsAt: null, currentCycle: null };

test('a verified subscription without a scheduled cancellation keeps its trial or active status', () => {
  assert.deepEqual(billingStatus({ ...base, status: 'trial', trialEndsAt: '2026-12-14T00:00:00Z' }), { kind: 'trial' });
  assert.deepEqual(billingStatus({ ...base, status: 'active', currentCycle: cycle }), { kind: 'active' });
});

test('a scheduled cancellation is the status and carries the date access ends', () => {
  assert.deepEqual(billingStatus({ ...base, status: 'active', currentCycle: cycle, scheduledCancellation: true }), {
    kind: 'ending',
    endsAt: cycle.endTime,
  });
  assert.deepEqual(
    billingStatus({ ...base, status: 'trial', trialEndsAt: '2026-12-14T00:00:00Z', scheduledCancellation: true }),
    { kind: 'ending', endsAt: '2026-12-14T00:00:00Z' },
  );
  assert.deepEqual(billingStatus({ ...base, status: 'active', scheduledCancellation: true }), {
    kind: 'ending',
    endsAt: null,
  });
});

test('unverified and inactive observations never read as active or ending', () => {
  for (const scheduledCancellation of [false, true]) {
    assert.deepEqual(billingStatus({ ...base, status: 'unavailable', scheduledCancellation }), { kind: 'unverified' });
    assert.deepEqual(billingStatus({ ...base, status: 'inactive', scheduledCancellation }), { kind: 'inactive' });
  }
});
