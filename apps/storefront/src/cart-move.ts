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

const CHECKOUT = '[name="checkout"], a[href*="/checkout"]';
/**
 * Holds the theme's checkout controls while the cart's lines are replaced. Checkout would refuse the old lines anyway,
 * and leaving halfway could leave both sets in the cart. A press shows the notice and says it again. Returns the
 * release.
 */
export function holdCheckout(notice: () => HTMLElement | undefined): () => void {
  const held = new Map<Element, string | null>();
  const mark = (control: Element) => {
    if (held.has(control)) return;
    held.set(control, control.getAttribute('aria-disabled'));
    control.setAttribute('aria-disabled', 'true');
  };
  document.querySelectorAll(CHECKOUT).forEach(mark);
  const hold = (event: Event) => {
    const control = event.target instanceof Element && event.target.closest(CHECKOUT);
    if (!control) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // The theme may have replaced its controls since.
    mark(control);
    const text = notice()?.querySelector('p');
    text?.scrollIntoView({ block: 'nearest' });
    // A live region only speaks when its text changes; an invisible space at the end changes it.
    if (text)
      text.textContent = text.textContent?.endsWith('\u00a0')
        ? text.textContent.slice(0, -1)
        : `${text.textContent}\u00a0`;
  };
  addEventListener('click', hold, true);
  return () => {
    removeEventListener('click', hold, true);
    // Unless the theme set its own value meanwhile.
    for (const [control, before] of held)
      if (control.getAttribute('aria-disabled') !== 'true') continue;
      else if (before === null) control.removeAttribute('aria-disabled');
      else control.setAttribute('aria-disabled', before);
  };
}

/**
 * Whether the store still shows this page's country and Market. After a change in another tab or in checkout an open
 * page names the old one, and would call a cart that is valid in the new one wrong, or sign it back. The cart page
 * names the current one. `undefined`: it could not be read.
 */
export async function pageIsCurrent(cartRoot: string, page: Element): Promise<boolean | undefined> {
  try {
    const response = await fetch(`${cartRoot}cart`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    const now = new DOMParser()
      .parseFromString(await response.text(), 'text/html')
      .querySelector('insignia-cart-repair');
    return now
      ? ['country', 'market-id'].every((name) => now.getAttribute(name) === page.getAttribute(name))
      : undefined;
  } catch {
    return undefined;
  }
}
