import type { DesignerQuoteReview } from '../../../../frontend/designer/src/quote-review';
import type { CartSnapshot } from '../cart.ts';

/** What removing every customized line takes out of the cart: each product once, with its total quantity. */
export function removedProducts(
  cart: Pick<CartSnapshot, 'customized' | 'shown'>,
): NonNullable<DesignerQuoteReview['removed']> {
  const quantities = new Map<string | undefined, number>();
  for (const { key, quantity } of cart.customized) {
    const title = cart.shown.get(key)?.title;
    quantities.set(title, (quantities.get(title) ?? 0) + quantity);
  }
  return [...quantities].map(([label, quantity]) => ({ ...(label ? { label } : {}), quantity }));
}
