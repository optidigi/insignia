import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  initialStoreSwitchState,
  type StoreSwitchEvent,
  type StoreSwitchState,
  storeSwitchChecked,
  storeSwitchReducer,
  storeSwitchRetry,
} from '../../src/shared/store-switch-state.ts';

const run = (events: StoreSwitchEvent[], from = initialStoreSwitchState()) =>
  events.reduce<StoreSwitchState>(storeSwitchReducer, from);
const ready = (enabled = true, canEdit = true) =>
  run([
    { type: 'load-started', generation: 1 },
    { type: 'loaded', generation: 1, enabled, canEdit },
  ]);

test('the switch shows nothing until the store choice is read, then the server value', () => {
  assert.equal(storeSwitchChecked(initialStoreSwitchState()), null);
  assert.equal(storeSwitchChecked(ready(true)), true);
  assert.equal(storeSwitchChecked(ready(false)), false);
  assert.equal(
    run([{ type: 'load-failed', generation: 1 }], run([{ type: 'load-started', generation: 1 }])).phase,
    'unavailable',
  );
});

test('a change shows the requested value only while it is saved, then the confirmed value', () => {
  const saving = run([{ type: 'change-requested', operation: 1, enabled: false }], ready(true));
  assert.equal(saving.phase, 'saving');
  assert.equal(storeSwitchChecked(saving), false);
  const saved = run([{ type: 'save-succeeded', operation: 1, enabled: false }], saving);
  assert.deepEqual(saved, {
    phase: 'ready',
    generation: 1,
    operation: 1,
    enabled: false,
    canEdit: true,
    notice: 'saved',
  });
  assert.equal(storeSwitchRetry(saved), null, 'nothing to retry after a save');
  const next = run([{ type: 'change-requested', operation: 2, enabled: true }], saved);
  assert.equal(next.phase, 'saving', 'the next change replaces the saved confirmation');
});

test('a failed or busy save can be retried with the value that was not saved; a conflict cannot', () => {
  const saving = run([{ type: 'change-requested', operation: 1, enabled: false }], ready(true));
  assert.equal(storeSwitchRetry(saving), null, 'nothing to retry while saving');
  assert.equal(storeSwitchRetry(run([{ type: 'save-failed', operation: 1, reason: 'failed' }], saving)), false);
  assert.equal(storeSwitchRetry(run([{ type: 'save-failed', operation: 1, reason: 'busy' }], saving)), false);
  assert.equal(storeSwitchRetry(run([{ type: 'save-conflicted', operation: 1 }], saving)), null);
  assert.equal(storeSwitchRetry(ready(true)), null);
});

test('a failed, busy or conflicting save settles back to the last confirmed value with its own notice', () => {
  const saving = run([{ type: 'change-requested', operation: 1, enabled: false }], ready(true));
  for (const [event, notice] of [
    [{ type: 'save-failed', operation: 1, reason: 'failed' }, 'save-failed'],
    [{ type: 'save-failed', operation: 1, reason: 'busy' }, 'busy'],
    [{ type: 'save-conflicted', operation: 1 }, 'changed-elsewhere'],
  ] as const) {
    const after = run([event], saving);
    assert.equal(storeSwitchChecked(after), true, notice);
    assert.equal(after.phase === 'ready' && after.notice, notice);
  }
  const reread = run(
    [
      { type: 'save-conflicted', operation: 1 },
      { type: 'load-started', generation: 2 },
      { type: 'loaded', generation: 2, enabled: false, canEdit: true },
    ],
    saving,
  );
  assert.deepEqual(reread, {
    phase: 'ready',
    generation: 2,
    operation: 1,
    enabled: false,
    canEdit: true,
    notice: 'changed-elsewhere',
  });
});

test('late, stale or unauthorized events change nothing', () => {
  const saving = run([{ type: 'change-requested', operation: 2, enabled: false }], ready(true));
  assert.equal(run([{ type: 'save-succeeded', operation: 1, enabled: false }], saving), saving, 'older operation');
  assert.equal(run([{ type: 'change-requested', operation: 3, enabled: true }], saving), saving, 'one save at a time');
  assert.equal(run([{ type: 'load-started', generation: 2 }], saving), saving, 'a reload waits for the save');
  assert.equal(run([{ type: 'loaded', generation: 7, enabled: false, canEdit: true }], ready()).phase, 'ready');
  const readOnly = ready(true, false);
  assert.equal(
    run([{ type: 'change-requested', operation: 1, enabled: false }], readOnly),
    readOnly,
    'read-only staff',
  );
  const same = ready(true);
  assert.equal(run([{ type: 'change-requested', operation: 1, enabled: true }], same), same, 'no-op change');
  assert.equal(run([{ type: 'loaded', generation: 1, enabled: false, canEdit: true }], same), same, 'not loading');
});
