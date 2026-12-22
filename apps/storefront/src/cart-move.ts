import type { CartMove } from './cart-review.ts';

/**
 * What the cart may do after the buyer moved to another country or Market (`cartMove`):
 * - `automatic`: renew by itself, the first time this tab sees this set in this country;
 * - `button`: let the buyer start it, because an attempt was interrupted or could not be answered;
 * - `review`: the server refused, or the buyer's own try failed too. Only the Designer remains.
 */
export type MoveStep = 'automatic' | 'button' | 'review';
type Attempt = CartMove & { at: number; next: MoveStep };
const KEY = 'insignia-cart-move-v1';
/** A page whose country changes on every load would otherwise renew and reload forever. */
const PAUSE_MS = 30_000;

export function moveStep(storage: Pick<Storage, 'getItem'>, move: CartMove, now = Date.now()): MoveStep {
  let last: Attempt | null;
  try {
    last = JSON.parse(storage.getItem(KEY) ?? 'null');
  } catch {
    return 'button';
  }
  if (!last) return 'automatic';
  if (last.set === move.set && last.country === move.country && last.marketId === move.marketId) return last.next;
  return now - last.at < PAUSE_MS ? 'button' : 'automatic';
}

/** Remembers an attempt and what may follow it. `false`: it can't be remembered, so nothing may run by itself. */
export function rememberMove(storage: Pick<Storage, 'setItem'>, move: CartMove, next: MoveStep, now = Date.now()) {
  try {
    storage.setItem(KEY, JSON.stringify({ ...move, at: now, next } satisfies Attempt));
    return true;
  } catch {
    return false;
  }
}

/**
 * Holds the theme's checkout controls while the cart's lines are replaced. Checkout would refuse the old lines anyway,
 * and leaving halfway could leave both sets in the cart. Returns the release.
 */
export function holdCheckout(held: () => void): () => void {
  const hold = (event: Event) => {
    if (!(event.target instanceof Element) || !event.target.closest('[name="checkout"], a[href*="/checkout"]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    held();
  };
  addEventListener('click', hold, true);
  return () => removeEventListener('click', hold, true);
}
