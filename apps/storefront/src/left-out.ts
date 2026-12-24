import type { BuyerConfig } from './buyer.ts';
import { adoptTabSession, readBuyerSession, sharedBuyerStorage } from './buyer-session.ts';

/** The part of the `insignia-buyer` element (element.tsx) this needs. */
type Buyer = HTMLElement & { undoLeftOut?: () => void; line?: string };

/**
 * Settles as `read` does. A NOT_IN_PLAN refusal (#1332) turns the buttons of the product that are on the page now to
 * "Unavailable"; a good answer turns them back. Any other failure says nothing about the plan and changes nothing.
 * Nothing is stored: a button the theme draws later, or after a reload, asks again. Where a cart item was to be
 * edited, a closed product (NOT_FOUND) says whether that item has to leave the cart (#1387).
 */
export async function noteAnswer(element: Buyer, read: Promise<BuyerConfig>): Promise<BuyerConfig> {
  const id = element.getAttribute('product-id');
  const buttons = () =>
    [...document.querySelectorAll<Buyer>('insignia-buyer:not([repair])')].filter(
      (buyer) => buyer.getAttribute('product-id') === id,
    );
  try {
    const source = await read;
    for (const buyer of buttons()) buyer.undoLeftOut?.();
    return source;
  } catch (error) {
    if ((error as { reason?: unknown } | null)?.reason === 'NOT_IN_PLAN' && !element.hasAttribute('repair')) {
      for (const buyer of buttons()) leaveOut(buyer);
      announce(element);
    }
    if ((error as { code?: unknown } | null)?.code === 'NOT_FOUND' && element.hasAttribute('repair'))
      throw (await Promise.race([isItemGone(element), new Promise<false>((no) => setTimeout(no, 4000, false))]))
        ? Object.assign(new Error('Customization refused'), { code: 'ITEM_GONE' })
        : error;
    throw error;
  }
}

/** Certain only by the server's own word: a product that is being published again is closed too, and its items stay. */
async function isItemGone(element: Buyer): Promise<boolean> {
  const proxyBase = element.getAttribute('proxy-base') ?? '/apps/insignia';
  const storage = sharedBuyerStorage();
  if (!(readBuyerSession(storage, proxyBase) ?? adoptTabSession(storage, proxyBase))) return false;
  try {
    const { isLineGone } = await import('./renewal.ts');
    return await isLineGone(
      {
        proxyBase,
        cartRoot: element.getAttribute('cart-root') ?? '/',
        productId: element.getAttribute('product-id') ?? '',
        country: element.getAttribute('country') ?? '',
        marketId: element.getAttribute('market-id') ?? '',
        storage: sessionStorage,
      },
      element.line,
    );
  } catch {
    return false;
  }
}

const word = (element: Element) => element.getAttribute('unavailable-label')?.trim() || 'Unavailable';

/** `aria-disabled`, as for Sold out: the button keeps the keyboard focus. */
function leaveOut(element: Buyer) {
  element.undoLeftOut?.();
  const button = element.querySelector(':scope > button[slot="trigger"]');
  // Only the words change; a theme icon stays.
  const text = [...(button?.childNodes ?? [])].find(
    (node): node is Text => node instanceof Text && node.data.trim() !== '',
  );
  if (!button || !text) return;
  const label = text.data;
  text.data = word(element);
  button.setAttribute('aria-disabled', 'true');
  element.undoLeftOut = () => {
    element.undoLeftOut = undefined;
    text.data = label;
    if (!element.hasAttribute('sold-out')) button.removeAttribute('aria-disabled');
  };
}

/** A changed button name isn't read out by itself. The region exists before its text, or it isn't read either. */
function announce(element: HTMLElement) {
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%)';
  element.shadowRoot?.append(status);
  setTimeout(() => {
    status.textContent = word(element);
  }, 100);
}
