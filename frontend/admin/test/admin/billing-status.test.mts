import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billingStatus, cancellationNotice, planEnding } from '../../src/shared/billing-status.ts';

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

test('the cancellation notice follows the derived status, not the raw flag', () => {
  const ending = billingStatus({ ...base, status: 'active', currentCycle: cycle, scheduledCancellation: true });
  assert.deepEqual(cancellationNotice(ending, false), { kind: 'wont-renew', endsAt: cycle.endTime });
  assert.deepEqual(cancellationNotice({ kind: 'ending', endsAt: null }, false), { kind: 'general' });
  // An unrecognised plan is unverified even when Shopify reports cancelAtEndOfCycle: no access-end claim.
  const unverified = billingStatus({ ...base, status: 'unavailable', scheduledCancellation: true });
  assert.equal(cancellationNotice(unverified, false), null);
  assert.equal(cancellationNotice({ kind: 'active' }, false), null);
});

test('a pending plan change keeps the end-date line neutral instead of saying the subscription won’t renew', () => {
  assert.deepEqual(cancellationNotice({ kind: 'ending', endsAt: cycle.endTime }, true), {
    kind: 'access-until',
    endsAt: cycle.endTime,
  });
  assert.deepEqual(cancellationNotice({ kind: 'ending', endsAt: null }, true), { kind: 'general' });
});

test('only a verified plan that ends without a next one asks on Home to choose a plan', () => {
  const ending = { ...base, status: 'active' as const, currentCycle: cycle, scheduledCancellation: true };
  assert.deepEqual(planEnding({ ...ending, pendingChange: false }), { endsAt: cycle.endTime });
  assert.equal(planEnding({ ...ending, pendingChange: true }), null);
  assert.equal(planEnding({ ...ending, scheduledCancellation: false, pendingChange: false }), null);
  assert.equal(planEnding({ ...ending, status: 'unavailable', pendingChange: false }), null);
});
