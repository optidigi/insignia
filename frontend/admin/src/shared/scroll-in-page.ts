/**
 * Brings an element into view inside this page only. `scrollIntoView` also scrolls the frames around the app: with
 * "start" or "center" it moved Shopify's clipped container, which the merchant cannot scroll back, and cut off the
 * editor toolbar.
 */
export function scrollInPage(element: Element | null | undefined, block: 'start' | 'center'): void {
  // Polaris hosts can be `display: contents`; their measurable wrapper is scrolled instead.
  let target = element;
  while (target && target.getBoundingClientRect().height === 0) target = target.parentElement;
  if (!target) return;
  const item = target;
  const { scrollMarginTop } = getComputedStyle(item);
  const distance = (top: number, height: number) => {
    const bounds = item.getBoundingClientRect();
    return block === 'start'
      ? bounds.top - (Number.parseFloat(scrollMarginTop) || 0) - top
      : bounds.top + bounds.height / 2 - (top + height / 2);
  };
  const page = document.scrollingElement;
  for (let parent = item.parentElement; parent && parent !== page; parent = parent.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(parent).overflowY)) continue;
    const top = parent.getBoundingClientRect().top + parent.clientTop;
    parent.scrollBy({ top: distance(top, parent.clientHeight), behavior: 'instant' });
  }
  window.scrollBy({ top: distance(0, document.documentElement.clientHeight), behavior: 'instant' });
}
