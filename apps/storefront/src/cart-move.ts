// Types only: this file loads after a country change, and sharing code with the page entry would split that entry.
import type { SignedLine } from './cart-review.ts';

/** One signed set (its shared prefix) and the other country or Market the buyer shops in now. */
export type CartMove = { set: string; country: string; marketId: string };
/**
 * For lines whose review reason is `context`: they are one signed set in the cart's currency, so only the country or
 * Market changed. The server may then sign the same offer for the new country without the Designer, if every price
 * there is the same.
 */
export function cartMove(
  [first, ...others]: (SignedLine | undefined)[],
  { currency, country, marketId }: { currency?: string; country?: string; marketId?: string },
): CartMove | undefined {
  if (!first || !country || !marketId || first.currency !== currency) return;
  if (others.some((line) => line?.prefix !== first.prefix)) return;
  return { set: first.prefix, country, marketId };
}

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

/**
 * Whether the store still shows this page's country and Market. After a change in another tab an open page names the old
 * one, and would call a cart that is valid in the new one wrong, or sign it back. The cart page names the current one.
 */
export async function pageIsCurrent(cartRoot: string, { country, marketId }: { country?: string; marketId?: string }) {
  try {
    const response = await fetch(`${cartRoot}cart`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    const now = page.querySelector('insignia-cart-repair');
    return !!now && now.getAttribute('country') === country && now.getAttribute('market-id') === marketId;
  } catch {
    return false;
  }
}
