import type { BillingView } from '@insignia/contracts';

/** Which product holds Free's one live place, as far as the editor has seen. */
export type FreeProductSlot = {
  /** The chosen product's number, null while none is chosen; undefined until Billing says so (store owner only). */
  holder: string | null | undefined;
  /** The holder is marked deleted in Shopify (#945). */
  holderDeleted: boolean;
  /** The current plan, not a pending one, is Free (the same test the Billing reader uses). */
  currentPlanFree: boolean;
  /** The Billing view read before a publish that took Free: its choice is out of date until read again. */
  staleBilling: BillingView | null;
  /** The active revision last seen for the product; a new one on Free means a publish took Free. */
  active: { productId: string; revision: string | null } | null;
  /** How many publishes took Free here; each asks for one new Billing read. */
  publishes: number;
};

export const unseenFreeProductSlot: FreeProductSlot = {
  holder: undefined,
  holderDeleted: false,
  currentPlanFree: false,
  staleBilling: null,
  active: null,
  publishes: 0,
};

export const productNumber = (productId: string) => /^gid:\/\/shopify\/Product\/([1-9][0-9]*)$/.exec(productId)?.[1];

/**
 * The slot after a render's reads. Seeing the same reads again changes nothing.
 *
 * A publish accepted on Free records this product as the Free choice in its own transaction (§6.6), whatever the slot
 * held before (a live holder refuses the publish). Its answer says nothing about Free, so the editor takes this
 * product as the Free product at once and reads Billing again to confirm it; the earlier read is set aside.
 */
export function seeFreeProductSlot(
  slot: FreeProductSlot,
  seen: {
    productId: string;
    /** Undefined until the product is read. */
    activeRevision: string | null | undefined;
    billing: BillingView | null;
  },
): FreeProductSlot {
  const { productId, activeRevision, billing } = seen;
  let next = slot;
  if (activeRevision !== undefined) {
    const number = productNumber(productId);
    const published =
      slot.active?.productId === productId && activeRevision !== null && activeRevision !== slot.active.revision;
    next = { ...slot, active: { productId, revision: activeRevision } };
    if (published && slot.currentPlanFree && slot.holder !== undefined && number)
      next = { ...next, holder: number, holderDeleted: false, staleBilling: billing, publishes: slot.publishes + 1 };
  }
  if (!billing || billing === next.staleBilling) return next;
  return {
    ...next,
    holder: billing.freeProductId,
    holderDeleted: billing.freeProductDeleted === true,
    currentPlanFree: billing.plan?.monthlyAmount === '0.00',
    staleBilling: null,
  };
}
