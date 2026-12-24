import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseRepairState,
  type RepairCause,
  type RepairState,
  repairOffers,
  repairView,
} from '../src/designer/repair-state.ts';

const summary = (state: RepairState) => {
  const view = repairView(state);
  return {
    heading: view.heading,
    label: view.label,
    help: view.help,
    actions: view.actions.map((offer) => `${offer.action}${offer.primary ? '*' : ''}:${offer.label}`),
  };
};
const repairRequired = {
  heading: 'customer:recovery.repairRequired',
  label: 'customer:recovery.repairRequired',
  help: 'customer:recovery.repairHelp',
} as const;
const removeGroup = 'remove-group:customer:recovery.removeGroup';
const removeAll = 'remove-all:customer:recovery.removeAll';
const retry = 'retry:common:actions.retry';

const cases: { state: RepairState; view: ReturnType<typeof summary> }[] = [
  // Removal is the only remedy, so it is the primary action, and the help says why the cart needs it.
  {
    state: { cause: 'unresolved-write' },
    view: {
      ...repairRequired,
      help: 'customer:recovery.unresolvedWriteHelp',
      actions: ['remove-all*:customer:recovery.removeAll', retry],
    },
  },
  {
    // The product changed under the open Designer: say so, and lead with Retry, which keeps the design.
    state: { cause: 'product-changed', canRemoveGroup: false, canRemoveAll: false },
    view: {
      ...repairRequired,
      help: 'customer:recovery.reviewRequired',
      actions: ['retry*:common:actions.retry', 'start:customer:recovery.startNew'],
    },
  },
  {
    state: { cause: 'product-changed', canRemoveGroup: true, canRemoveAll: true },
    view: {
      ...repairRequired,
      help: 'customer:recovery.reviewRequired',
      actions: ['retry*:common:actions.retry', 'start:customer:recovery.startNew', removeGroup, removeAll],
    },
  },
  {
    state: { cause: 'review-required', canStart: false, canRemoveGroup: false, canRemoveAll: false },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:recovery.repairRequired',
      help: 'customer:recovery.unavailableHelp',
      actions: [retry],
    },
  },
  {
    state: { cause: 'review-required', canStart: true, canRemoveGroup: true, canRemoveAll: true },
    view: { ...repairRequired, actions: ['start*:customer:recovery.startNew', removeGroup, removeAll, retry] },
  },
  {
    state: { cause: 'review-required', canStart: false, canRemoveGroup: false, canRemoveAll: true },
    view: { ...repairRequired, actions: [removeAll, retry] },
  },
  {
    // Nothing in the cart to remove: the customization is simply unavailable.
    state: { cause: 'review-required', canStart: true, canRemoveGroup: false, canRemoveAll: false },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:recovery.repairRequired',
      help: undefined,
      actions: ['start*:customer:recovery.startNew', retry],
    },
  },
];

test('every repair cause derives its copy and actions in one place', () => {
  const covered = new Set<RepairCause>(cases.map(({ state }) => state.cause));
  assert.deepEqual([...covered].sort(), ['product-changed', 'review-required', 'unresolved-write']);
  for (const { state, view } of cases) assert.deepEqual(summary(state), view, state.cause);
});

test('only an offered action is reported as offered', () => {
  assert.equal(repairOffers({ cause: 'unresolved-write' }, 'remove-all'), true);
  assert.equal(repairOffers({ cause: 'unresolved-write' }, 'start'), false);
  assert.equal(repairOffers(undefined, 'start'), false);
});

test('a repair state crossing the frame is rebuilt from its own fields only', () => {
  for (const { state } of cases) assert.deepEqual(parseRepairState(structuredClone(state)), state);
  // Fields of another cause are dropped, never rendered.
  assert.deepEqual(parseRepairState({ cause: 'unresolved-write', canStart: true }), { cause: 'unresolved-write' });
  for (const invalid of [
    undefined,
    null,
    'cart-changed',
    { canStart: true, canRemoveGroup: false },
    { cause: 'unknown' },
    // What an older page may still send.
    { cause: 'earlier-session', lines: 'valid', canRemoveAll: true },
    { cause: 'review-required', canStart: true, canRemoveGroup: 'yes', canRemoveAll: true },
  ])
    assert.equal(parseRepairState(invalid), undefined, JSON.stringify(invalid));
});
