import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectPublicationState } from '../../src/server/admin/activation-state.ts';

test('the admin state follows the phase, and the status only for a publish that ended', () => {
  const state = (phase: string | null, status?: string, extra: { unpreparedLapsed?: boolean; live?: boolean } = {}) =>
    projectPublicationState({ phase, live: false, ...(status ? { status } : {}), ...extra });
  assert.equal(state(null), 'DRAFT');
  assert.equal(state(null, undefined, { live: true }), 'ACTIVE');
  assert.equal(state('active', 'activated'), 'ACTIVE');
  for (const [phase, expected] of [
    ['intent', 'PUBLISH_REQUESTED'],
    ['prepared', 'PUBLISH_REQUESTED'],
    ['shop-config-written', 'REMOTE_PENDING'],
    ['pending-written', 'REMOTE_PENDING'],
    ['policy-written', 'REMOTE_PENDING'],
    ['ready-written', 'REMOTE_PENDING'],
    ['activation-pending', 'ACTIVATION_WAITING_RELEASE'],
  ] as const) {
    assert.equal(state(phase, 'requested'), expected);
    assert.equal(state(phase, 'failed'), 'FAILED', phase);
  }
  assert.equal(state('intent', 'requested', { unpreparedLapsed: true }), 'FAILED');
  assert.equal(state('conflict', 'failed'), 'CONFLICT');
});
