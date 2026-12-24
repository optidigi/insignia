export type RepairAction = 'start' | 'remove-group' | 'remove-all' | 'confirm' | 'retry';

/** Why the design can't go into the cart as it is. One cause each; a field exists only for the causes it belongs to. */
export type RepairState =
  /** An unknown cart write blocks this tab until the buyer confirms a removal, even with no visible line (#339). */
  | { cause: 'unresolved-write' }
  /**
   * The product changed under the open Designer: it was republished, or its price or stock declined the acceptance for
   * more than a sold-out selection the buyer can change in Quantities. It can still be customized, so Retry leads: it
   * continues this design on the product as it is now. `canRemoveGroup`: this design's own cart line is still there.
   */
  | { cause: 'product-changed'; canRemoveGroup: boolean; canRemoveAll: boolean }
  /**
   * The changed product can't be customized, or no longer with this design's choices: the buyer chooses. `canRemoveGroup`: this design's own cart line is still there.
   */
  | { cause: 'review-required'; canStart: boolean; canRemoveGroup: boolean; canRemoveAll: boolean };
export type RepairCause = RepairState['cause'];

type RepairCopy =
  | 'customer:recovery.repairRequired'
  | 'customer:recovery.repairHelp'
  | 'customer:recovery.reviewRequired'
  | 'customer:chrome.unavailable'
  | 'customer:recovery.unavailableHelp'
  | 'customer:recovery.unresolvedWriteHelp'
  | 'customer:recovery.startNew'
  | 'customer:recovery.removeGroup'
  | 'customer:recovery.removeAll'
  | 'common:actions.retry';
export type RepairOffer = { action: Exclude<RepairAction, 'confirm'>; label: RepairCopy; primary: boolean };
export type RepairView = {
  heading: RepairCopy;
  /** The region's accessible name. */
  label: RepairCopy;
  help?: RepairCopy;
  /** In display order: a leading Retry, Start, Remove group, Remove all, any other Retry; then Close. */
  actions: RepairOffer[];
};

const removeGroup: RepairOffer = { action: 'remove-group', label: 'customer:recovery.removeGroup', primary: false };
const removeAll: RepairOffer = { action: 'remove-all', label: 'customer:recovery.removeAll', primary: false };
const retry: RepairOffer = { action: 'retry', label: 'common:actions.retry', primary: false };

/**
 * A cart review: with nothing in the cart to remove, the customization is simply unavailable. With nothing to start
 * either (e.g. the product has no published customization), the buyer is told so in plain words.
 */
function review(start: RepairCopy | undefined, canRemoveGroup: boolean, canRemoveAll: boolean): RepairView {
  return {
    heading: canRemoveAll ? 'customer:recovery.repairRequired' : 'customer:chrome.unavailable',
    label: 'customer:recovery.repairRequired',
    ...(canRemoveAll
      ? { help: 'customer:recovery.repairHelp' as const }
      : start
        ? {}
        : { help: 'customer:recovery.unavailableHelp' as const }),
    actions: [
      ...(start ? [{ action: 'start' as const, label: start, primary: true }] : []),
      ...(canRemoveGroup ? [removeGroup] : []),
      ...(canRemoveAll ? [removeAll] : []),
      retry,
    ],
  };
}

/** The one place a repair cause's copy and offered actions are decided. */
export function repairView(state: RepairState): RepairView {
  switch (state.cause) {
    // Start discards the design, so Retry, which keeps it, is the primary action.
    case 'product-changed':
      return {
        heading: 'customer:recovery.repairRequired',
        label: 'customer:recovery.repairRequired',
        help: 'customer:recovery.reviewRequired',
        actions: [
          { ...retry, primary: true },
          { action: 'start', label: 'customer:recovery.startNew', primary: false },
          ...(state.canRemoveGroup ? [removeGroup] : []),
          ...(state.canRemoveAll ? [removeAll] : []),
        ],
      };
    case 'review-required':
      return review(
        state.canStart ? 'customer:recovery.startNew' : undefined,
        state.canRemoveGroup,
        state.canRemoveAll,
      );
    // Removal is the only remedy, so it is the primary action and the help says why it is needed.
    case 'unresolved-write':
      return {
        heading: 'customer:recovery.repairRequired',
        label: 'customer:recovery.repairRequired',
        help: 'customer:recovery.unresolvedWriteHelp',
        actions: [{ ...removeAll, primary: true }, retry],
      };
  }
}

/** Whether the view for `state` offers `action`. */
export function repairOffers(state: RepairState | undefined, action: RepairOffer['action']) {
  return !!state && repairView(state).actions.some((offer) => offer.action === action);
}

/** Whether this design's own cart line is known to be there still. */
export function keepsCartLine(state: RepairState) {
  return 'canRemoveGroup' in state && state.canRemoveGroup;
}

/** A repair state that crossed the frame, rebuilt from its known fields; anything else is `undefined`. */
export function parseRepairState(value: unknown): RepairState | undefined {
  if (!value || typeof value !== 'object' || !('cause' in value)) return undefined;
  const flag = (key: string) => {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'boolean' ? field : undefined;
  };
  const canRemoveAll = flag('canRemoveAll');
  switch (value.cause) {
    case 'unresolved-write':
      return { cause: value.cause };
    case 'product-changed': {
      const canRemoveGroup = flag('canRemoveGroup');
      return canRemoveGroup === undefined || canRemoveAll === undefined
        ? undefined
        : { cause: value.cause, canRemoveGroup, canRemoveAll };
    }
    case 'review-required': {
      const canStart = flag('canStart'),
        canRemoveGroup = flag('canRemoveGroup');
      return canStart === undefined || canRemoveGroup === undefined || canRemoveAll === undefined
        ? undefined
        : { cause: value.cause, canStart, canRemoveGroup, canRemoveAll };
    }
    default:
      return undefined;
  }
}
