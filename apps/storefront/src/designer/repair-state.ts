import type { EarlierSessionCart } from '../buyer.ts';

/** Whether checkout surely accepts or surely refuses the cart's customized lines now. */
export type CheckoutOutlook = 'accepted' | 'refused' | 'unknown';

export type RepairAction = 'start' | 'remove-group' | 'remove-all' | 'confirm' | 'retry' | 'cart';

/**
 * Why the cart repair view is shown. One cause each; a field exists only for the causes it belongs to, so an
 * earlier session's lines never come with a start or reopen offer, and only a moved cart line offers a reopen.
 */
export type RepairState =
  /** This design is still in the cart, but its line changed outside the open Designer (#341): reopen it from the cart. */
  | { cause: 'cart-changed' }
  /**
   * An earlier session accepted the cart's customized lines and this one cannot change them (#340): `valid` lines can
   * be kept for checkout, `expired` ones only removed.
   */
  | { cause: 'earlier-session'; lines: EarlierSessionCart; canRemoveAll: boolean }
  /** An unknown cart write blocks this tab until the buyer confirms a removal, even with no visible line (#339). */
  | { cause: 'unresolved-write' }
  /**
   * The customization cannot be shown now (unavailable for the product, unreadable or incompatible): another try may
   * help, and observed removal is offered beside it.
   */
  | { cause: 'unavailable'; canRemoveAll: boolean }
  /**
   * The product has no live customization now (#1222): the store took it off, or is publishing it again, which can't be
   * told apart here. Another try may help. `checkout`: what checkout does now with the items already in the cart.
   */
  | { cause: 'not-customizable-now'; canRemoveAll: boolean; checkout: CheckoutOutlook }
  /**
   * The server refused the cart's customized lines (cart-state `REVIEW_REQUIRED`: a changed, mixed or expired set), so
   * no design can be added beside them: removing them is the remedy and the primary action.
   */
  | { cause: 'unverified-cart' }
  /**
   * The storefront's current country, Market or currency is one Insignia does not serve (`UNSUPPORTED_MARKET`), so
   * the cart's customized lines cannot be re-signed here: only observed removal is offered, as the primary action.
   */
  | { cause: 'unsupported-context'; canRemoveAll: boolean }
  /** The same for a company (Shopify B2B) whose price for this product can't be signed, such as a volume price (#1228). */
  | { cause: 'company-buyer'; canRemoveAll: boolean }
  /**
   * The product changed under the open Designer: it was republished, or its price or stock declined the acceptance for
   * more than a sold-out selection the buyer can change in Quantities. It can still be customized, so Retry leads: it
   * continues this design on the product as it is now. `canRemoveGroup`: this design's own cart line is still there.
   */
  | { cause: 'product-changed'; canRemoveGroup: boolean; canRemoveAll: boolean }
  /**
   * This design's cart line is gone or cannot be restored, or the changed product cannot be customized: the buyer
   * chooses. `canRemoveGroup`: this design's own cart line is still there.
   */
  | { cause: 'review-required'; canStart: boolean; canRemoveGroup: boolean; canRemoveAll: boolean };
export type RepairCause = RepairState['cause'];

type RepairCopy =
  | 'customer:recovery.repairRequired'
  | 'customer:recovery.repairHelp'
  | 'customer:recovery.reviewRequired'
  | 'customer:chrome.unavailable'
  | 'customer:recovery.earlierSession'
  | 'customer:recovery.earlierSessionHelp'
  | 'customer:recovery.earlierSessionExpiredHelp'
  | 'customer:recovery.unavailableHelp'
  | 'customer:recovery.unresolvedWriteHelp'
  | 'customer:recovery.unverifiedHelp'
  | 'customer:recovery.unsupportedMarket'
  | 'customer:recovery.companyBuyer'
  | 'customer:recovery.notCustomizableNow'
  | 'customer:recovery.notCustomizableNowCheckOut'
  | 'customer:recovery.startNew'
  | 'customer:recovery.reopenFromCart'
  | 'customer:recovery.removeGroup'
  | 'customer:recovery.removeAll'
  | 'customer:chrome.viewCart'
  | 'common:actions.retry';
export type RepairOffer = { action: Exclude<RepairAction, 'confirm'>; label: RepairCopy; primary: boolean };
export type RepairView = {
  heading: RepairCopy;
  /** The region's accessible name. */
  label: RepairCopy;
  help?: RepairCopy;
  /** In display order: View cart, a leading Retry, Start/Reopen, Remove group, Remove all, any other Retry; then Close. */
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

function onlyRemoval(help: RepairCopy): RepairView {
  return {
    heading: 'customer:recovery.repairRequired',
    label: 'customer:recovery.repairRequired',
    help,
    actions: [{ ...removeAll, primary: true }, retry],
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
    case 'unavailable':
      return review(undefined, false, state.canRemoveAll);
    // The product's state says nothing about the cart: removal leads only when checkout refuses these items anyway.
    case 'not-customizable-now':
      return {
        heading: 'customer:chrome.unavailable',
        label: 'customer:chrome.unavailable',
        help: !state.canRemoveAll
          ? 'customer:recovery.unavailableHelp'
          : state.checkout === 'accepted'
            ? 'customer:recovery.notCustomizableNowCheckOut'
            : 'customer:recovery.notCustomizableNow',
        actions: [...(state.canRemoveAll ? [{ ...removeAll, primary: state.checkout === 'refused' }] : []), retry],
      };
    // Removal is the only remedy for these two, so it is the primary action and the help says why it is needed.
    case 'unverified-cart':
      return onlyRemoval('customer:recovery.unverifiedHelp');
    case 'unresolved-write':
      return onlyRemoval('customer:recovery.unresolvedWriteHelp');
    // Another try or a new design cannot change the storefront context or the buyer, so neither is offered.
    case 'unsupported-context':
    case 'company-buyer':
      return {
        heading: 'customer:chrome.unavailable',
        label: 'customer:chrome.unavailable',
        help:
          state.cause === 'company-buyer' ? 'customer:recovery.companyBuyer' : 'customer:recovery.unsupportedMarket',
        actions: state.canRemoveAll ? [{ ...removeAll, primary: true }] : [],
      };
    case 'cart-changed':
      return review('customer:recovery.reopenFromCart', false, true);
    // Another try cannot change which session owns the cart's lines, and this one can neither reopen nor replace them.
    case 'earlier-session':
      return {
        heading: 'customer:recovery.earlierSession',
        label: 'customer:recovery.earlierSession',
        help:
          state.lines === 'valid'
            ? 'customer:recovery.earlierSessionHelp'
            : 'customer:recovery.earlierSessionExpiredHelp',
        actions: [
          ...(state.lines === 'valid'
            ? [{ action: 'cart' as const, label: 'customer:chrome.viewCart' as const, primary: true }]
            : []),
          ...(state.canRemoveAll ? [removeAll] : []),
        ],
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
    case 'cart-changed':
    case 'unresolved-write':
    case 'unverified-cart':
      return { cause: value.cause };
    case 'unavailable':
    case 'unsupported-context':
    case 'company-buyer':
      return canRemoveAll === undefined ? undefined : { cause: value.cause, canRemoveAll };
    case 'not-customizable-now': {
      const checkout = 'checkout' in value ? value.checkout : undefined;
      return canRemoveAll !== undefined && (checkout === 'accepted' || checkout === 'refused' || checkout === 'unknown')
        ? { cause: value.cause, canRemoveAll, checkout }
        : undefined;
    }
    case 'earlier-session': {
      const lines = 'lines' in value ? value.lines : undefined;
      return (lines === 'valid' || lines === 'expired') && canRemoveAll !== undefined
        ? { cause: value.cause, lines, canRemoveAll }
        : undefined;
    }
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
