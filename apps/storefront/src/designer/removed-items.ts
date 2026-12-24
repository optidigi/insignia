import type { CartSnapshot } from '../cart.ts';

export type RemovedItem = { label?: string; quantity: number };
/** What removing every customized line takes out of the cart: each product once, with its total quantity. */
export function removedProducts(cart: Pick<CartSnapshot, 'customized' | 'shown'>): RemovedItem[] {
  const quantities = new Map<string | undefined, number>();
  for (const { key, quantity } of cart.customized) {
    const title = cart.shown.get(key)?.title;
    quantities.set(title, (quantities.get(title) ?? 0) + quantity);
  }
  return [...quantities].map(([label, quantity]) => ({ ...(label ? { label } : {}), quantity }));
}
