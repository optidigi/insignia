/** The most that one cart can hold; crates/cart-authorization has the same numbers. */
export const BUYER_CART_CAPACITY = {
  /** Customized lines: each is one variant with one design. */
  variants: 64,
  /** Pieces of one customized line. */
  quantity: 500_000,
  /** Lines of any kind, in a cart with a customized line. */
  cartLines: 200,
} as const;
/** Add to cart adds the new signed set before it removes the old one, so a cart can hold two. */
export const OBSERVED_CART_LINES = 2 * BUYER_CART_CAPACITY.variants;
export type BuyerCartCapacityExceeded = 'SIGNED_SET' | 'CART_LINES';
export function buyerCartCapacityExceeded(
  groups: readonly { variants: readonly { quantity: number }[] }[],
  ordinaryLineCount = 0,
): BuyerCartCapacityExceeded | undefined {
  const quantities = groups.flatMap((group) => group.variants.map((variant) => variant.quantity));
  if (
    quantities.length > BUYER_CART_CAPACITY.variants ||
    quantities.some((quantity) => quantity > BUYER_CART_CAPACITY.quantity)
  )
    return 'SIGNED_SET';
  return quantities.length + ordinaryLineCount > BUYER_CART_CAPACITY.cartLines ? 'CART_LINES' : undefined;
}
