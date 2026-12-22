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
  {
    state: { cause: 'cart-changed' },
    view: { ...repairRequired, actions: ['start*:customer:recovery.reopenFromCart', removeAll, retry] },
  },
  {
    state: { cause: 'earlier-session', lines: 'valid', canRemoveAll: true },
    view: {
      heading: 'customer:recovery.earlierSession',
      label: 'customer:recovery.earlierSession',
      help: 'customer:recovery.earlierSessionHelp',
      actions: ['cart*:customer:chrome.viewCart', removeAll],
    },
  },
  {
    state: { cause: 'earlier-session', lines: 'expired', canRemoveAll: false },
    view: {
      heading: 'customer:recovery.earlierSession',
      label: 'customer:recovery.earlierSession',
      help: 'customer:recovery.earlierSessionExpiredHelp',
      actions: [],
    },
  },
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
    // The server refused the cart's customized lines (changed, mixed or expired): only removal lets the buyer
    // customize again.
    state: { cause: 'unverified-cart' },
    view: {
      ...repairRequired,
      help: 'customer:recovery.unverifiedHelp',
      actions: ['remove-all*:customer:recovery.removeAll', retry],
    },
  },
  {
    // Customization is unavailable for now or could not be read: another try may help, so removal is not pressed.
    state: { cause: 'unavailable', canRemoveAll: true },
    view: { ...repairRequired, actions: [removeAll, retry] },
  },
  {
    // Nothing to remove or start: the buyer is told plainly that customization isn't available now.
    state: { cause: 'unavailable', canRemoveAll: false },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:recovery.repairRequired',
      help: 'customer:recovery.unavailableHelp',
      actions: [retry],
    },
  },
  {
    // Taken off or being published again: Retry may help, and the items are fine as they are.
    state: { cause: 'not-customizable-now', canRemoveAll: true, checkout: 'accepted' },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.notCustomizableNowCheckOut',
      actions: [removeAll, retry],
    },
  },
  {
    state: { cause: 'not-customizable-now', canRemoveAll: true, checkout: 'unknown' },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.notCustomizableNow',
      actions: [removeAll, retry],
    },
  },
  {
    state: { cause: 'not-customizable-now', canRemoveAll: true, checkout: 'refused' },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.notCustomizableNow',
      actions: ['remove-all*:customer:recovery.removeAll', retry],
    },
  },
  {
    state: { cause: 'not-customizable-now', canRemoveAll: false, checkout: 'unknown' },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.unavailableHelp',
      actions: [retry],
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
  {
    // The storefront's country or Market is not supported: say so at once and lead with removal. Retry and Start
    // cannot change the context, so neither is offered.
    state: { cause: 'unsupported-context', canRemoveAll: true },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.unsupportedMarket',
      actions: ['remove-all*:customer:recovery.removeAll'],
    },
  },
  {
    state: { cause: 'unsupported-context', canRemoveAll: false },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.unsupportedMarket',
      actions: [],
    },
  },
  {
    // Buying for a company (Shopify B2B): the same view with its own reason.
    state: { cause: 'company-buyer', canRemoveAll: true },
    view: {
      heading: 'customer:chrome.unavailable',
      label: 'customer:chrome.unavailable',
      help: 'customer:recovery.companyBuyer',
      actions: ['remove-all*:customer:recovery.removeAll'],
    },
  },
];

test('every repair cause derives its copy and actions in one place', () => {
  const covered = new Set<RepairCause>(cases.map(({ state }) => state.cause));
  assert.deepEqual([...covered].sort(), [
    'cart-changed',
    'company-buyer',
    'earlier-session',
    'not-customizable-now',
    'product-changed',
    'review-required',
    'unavailable',
    'unresolved-write',
    'unsupported-context',
    'unverified-cart',
  ]);
  for (const { state, view } of cases) assert.deepEqual(summary(state), view, state.cause);
});

test('only an offered action is reported as offered', () => {
  assert.equal(repairOffers({ cause: 'cart-changed' }, 'start'), true);
  assert.equal(repairOffers({ cause: 'earlier-session', lines: 'valid', canRemoveAll: true }, 'start'), false);
  assert.equal(repairOffers({ cause: 'earlier-session', lines: 'valid', canRemoveAll: true }, 'retry'), false);
  assert.equal(repairOffers({ cause: 'unresolved-write' }, 'remove-all'), true);
  assert.equal(repairOffers({ cause: 'unverified-cart' }, 'remove-all'), true);
  assert.equal(repairOffers(undefined, 'start'), false);
  assert.equal(repairOffers({ cause: 'unsupported-context', canRemoveAll: true }, 'remove-all'), true);
  assert.equal(repairOffers({ cause: 'unsupported-context', canRemoveAll: true }, 'start'), false);
  assert.equal(repairOffers({ cause: 'unsupported-context', canRemoveAll: true }, 'retry'), false);
});

test('a repair state crossing the frame is rebuilt from its own fields only', () => {
  for (const { state } of cases) assert.deepEqual(parseRepairState(structuredClone(state)), state);
  // Fields of another cause are dropped, never rendered.
  assert.deepEqual(
    parseRepairState({
      cause: 'earlier-session',
      lines: 'valid',
      canRemoveAll: true,
      canStart: true,
      reopensCartLine: true,
    }),
    { cause: 'earlier-session', lines: 'valid', canRemoveAll: true },
  );
  assert.deepEqual(parseRepairState({ cause: 'cart-changed', canRemoveGroup: true }), { cause: 'cart-changed' });
  for (const invalid of [
    undefined,
    null,
    'cart-changed',
    { canStart: true, canRemoveGroup: false },
    { cause: 'unknown' },
    { cause: 'unavailable' },
    { cause: 'unsupported-context' },
    { cause: 'earlier-session', lines: 'other', canRemoveAll: true },
    { cause: 'earlier-session', lines: 'valid' },
    { cause: 'review-required', canStart: true, canRemoveGroup: 'yes', canRemoveAll: true },
  ])
    assert.equal(parseRepairState(invalid), undefined, JSON.stringify(invalid));
});
