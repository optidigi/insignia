import type { BuyerConfig } from './buyer.ts';
import { adoptTabSession, readBuyerSession, sharedBuyerStorage } from './buyer-session.ts';

type Buyer = HTMLElement & { undoUnavailable?: () => void; line?: string };

export async function noteAnswer(
  element: Buyer,
  read: Promise<BuyerConfig>,
  signal: AbortSignal,
): Promise<BuyerConfig> {
  const id = element.getAttribute('product-id');
  const buttons = () =>
    [...document.querySelectorAll<Buyer>('insignia-buyer:not([repair])')].filter(
      (buyer) => buyer.getAttribute('product-id') === id,
    );
  try {
    const source = await read;
    signal.throwIfAborted();
    for (const buyer of buttons()) buyer.undoUnavailable?.();
    return source;
  } catch (error) {
    signal.throwIfAborted();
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

/** A product being published again is closed too, and its items stay. */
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

/** `aria-disabled` keeps the button's keyboard focus. */
function leaveOut(element: Buyer) {
  element.undoUnavailable?.();
  const button = element.querySelector(':scope > button[slot="trigger"]');
  const text = [...(button?.childNodes ?? [])].find(
    (node): node is Text => node instanceof Text && node.data.trim() !== '',
  );
  if (!button || !text) return;
  const label = text.data;
  text.data = word(element);
  button.setAttribute('aria-disabled', 'true');
  element.undoUnavailable = () => {
    element.undoUnavailable = undefined;
    text.data = label;
    if (!element.hasAttribute('sold-out')) button.removeAttribute('aria-disabled');
  };
}

/** A live region must exist before its text, or the text isn't read out. */
function announce(element: HTMLElement) {
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%)';
  element.shadowRoot?.append(status);
  setTimeout(() => {
    status.textContent = word(element);
  }, 100);
}
