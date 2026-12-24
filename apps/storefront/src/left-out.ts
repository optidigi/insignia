import type { BuyerConfig } from './buyer.ts';

/** The part of the `insignia-buyer` element (element.tsx) this needs. */
type Buyer = HTMLElement & { undoLeftOut?: () => void };

/**
 * Settles as `read` does. A NOT_IN_PLAN refusal (#1332) turns the buttons of the product that are on the page now to
 * "Unavailable"; a good answer turns them back. Any other failure says nothing about the plan and changes nothing.
 * Nothing is stored: a button the theme draws later, or after a reload, asks again.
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
    throw error;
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
