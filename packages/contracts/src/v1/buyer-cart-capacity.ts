import { z } from 'zod';

export interface BuyerCartCapacity {
  /** Customized lines: each is one variant with one design. */
  readonly variants: number;
  /** Pieces of one customized line. */
  readonly quantity: number;
  /** Customized pieces in the whole cart, when that has a limit of its own. */
  readonly cartQuantity?: number | undefined;
  /** Lines of any kind, in a cart with a customized line. */
  readonly cartLines: number;
}
const count = z.number().int().positive();
export const BuyerCartCapacitySchema = z.strictObject({
  variants: count,
  quantity: count,
  cartQuantity: count.optional(),
  cartLines: count,
});
/** The most that one cart can hold; crates/cart-authorization has the same numbers. What a store takes now follows
 * from its release (`releaseCartCapacity`). */
export const BUYER_CART_CAPACITY = {
  variants: 64,
  quantity: 500_000,
  cartLines: 200,
} as const satisfies BuyerCartCapacity;
/** Add to cart adds the new signed set before it removes the old one, so a cart can hold two. */
export const OBSERVED_CART_LINES = 2 * BUYER_CART_CAPACITY.variants;
/** For Functions that read at most 32 lines. Also what a server without `cartCapacity` in its configuration takes. */
export const EARLIER_CART_CAPACITY = {
  variants: 32,
  quantity: 10_000,
  cartQuantity: 10_000,
  cartLines: 200,
} as const satisfies BuyerCartCapacity;
/** `maxLines` of the active release profile. */
export function releaseCartCapacity(maxLines: 32 | 64): BuyerCartCapacity {
  return maxLines === 64 ? BUYER_CART_CAPACITY : EARLIER_CART_CAPACITY;
}
export type BuyerCartCapacityExceeded = 'SIGNED_SET' | 'CART_LINES';
export function buyerCartCapacityExceeded(
  capacity: BuyerCartCapacity,
  groups: readonly { variants: readonly { quantity: number }[] }[],
  ordinaryLineCount = 0,
): BuyerCartCapacityExceeded | undefined {
  const quantities = groups.flatMap((group) => group.variants.map((variant) => variant.quantity));
  if (
    quantities.length > capacity.variants ||
    quantities.some((quantity) => quantity > capacity.quantity) ||
    (capacity.cartQuantity !== undefined &&
      quantities.reduce((sum, quantity) => sum + quantity, 0) > capacity.cartQuantity)
  )
    return 'SIGNED_SET';
  return quantities.length + ordinaryLineCount > capacity.cartLines ? 'CART_LINES' : undefined;
}
