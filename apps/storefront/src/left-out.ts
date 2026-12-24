import type { BuyerConfig } from './buyer.ts';

/**
 * Products the shop's plan leaves out, by the server's answer on this page (#1332). In memory only: a reload shows
 * "Customize" again, so a bigger plan works at once. Loaded with the buyer API on intent, never with the page.
 */
const leftOut = new Set<string>();
const labels = new WeakMap<Element, string>();
let observer: MutationObserver | undefined;

/**
 * Settles as `read` does. A NOT_IN_PLAN refusal turns every button of the product on this page to "Unavailable";
 * a good answer turns them back. Any other failure says nothing about the plan and changes nothing.
 */
export async function noteAnswer(element: HTMLElement, read: Promise<BuyerConfig>): Promise<BuyerConfig> {
  const id = element.getAttribute('product-id') ?? '';
  try {
    const source = await read;
    if (leftOut.delete(id)) sync();
    return source;
  } catch (error) {
    if ((error as { reason?: unknown } | null)?.reason === 'NOT_IN_PLAN' && !element.hasAttribute('repair')) {
      leftOut.add(id);
      sync();
      announce(element);
    }
    throw error;
  }
}

const word = (element: Element) => element.getAttribute('unavailable-label')?.trim() || 'Unavailable';

/** Themes draw buttons again (a variant change, a quick view, more cards), so new ones follow until a reload. */
function sync() {
  for (const element of document.querySelectorAll('insignia-buyer:not([repair])')) show(element);
  if (!leftOut.size) {
    observer?.disconnect();
    observer = undefined;
  } else if (!observer) {
    observer = new MutationObserver(sync);
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['aria-disabled', 'left-out', 'product-id'],
    });
  }
}

/** Writes only what differs: the observer sees these writes too. `aria-disabled` keeps the keyboard focus. */
function show(element: Element) {
  const button = element.querySelector(':scope > button[slot="trigger"]');
  if (!button) return;
  const text = [...button.childNodes].find((node): node is Text => node instanceof Text && node.data.trim() !== '');
  if (leftOut.has(element.getAttribute('product-id') ?? '')) {
    if (!element.hasAttribute('left-out')) element.setAttribute('left-out', '');
    if (button.getAttribute('aria-disabled') !== 'true') button.setAttribute('aria-disabled', 'true');
    if (text && text.data !== word(element)) {
      labels.set(element, text.data);
      text.data = word(element);
    }
  } else if (element.hasAttribute('left-out')) {
    element.removeAttribute('left-out');
    if (!element.hasAttribute('sold-out')) button.removeAttribute('aria-disabled');
    const label = labels.get(element);
    if (text && label !== undefined && text.data === word(element)) text.data = label;
    labels.delete(element);
  }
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
