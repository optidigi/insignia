/**
 * Brings an element into view inside this page only. The nearest scrolling container places it at the start or center;
 * the containers and the page around that one move only as far as needed to show it. Shopify ends the app's document
 * with a spacer for its floating bottom bar, so the page can scroll even when the editor fills the frame.
 * `scrollIntoView` also scrolls the frames around the app: with "start" or "center" it moved Shopify's clipped
 * container, which the merchant cannot scroll back, and cut off the editor toolbar.
 */
export function scrollInPage(element: Element | null | undefined, block: 'start' | 'center' | 'nearest'): void {
  if (!element) return;
  const ancestors: Element[] = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) ancestors.push(parent);
  const measurable = (item: Element) => item.getBoundingClientRect().height > 0;
  // Polaris hosts can be `display: contents`. Measure what they render: a parent can be a whole column.
  const item = [
    element,
    ...(element.shadowRoot?.querySelectorAll('*') ?? []),
    ...element.querySelectorAll('*'),
    ...ancestors,
  ].find(measurable);
  if (!item) return;
  const { scrollMarginTop } = getComputedStyle(item);
  let placedIn: Element | null = null;
  // Like scrollIntoView, keep clear of a pinned header or canvas that the scroller reserves with scroll-padding.
  const distance = (scroller: Element, edge: number, size: number) => {
    const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(scroller);
    const top = edge + (Number.parseFloat(scrollPaddingTop) || 0);
    const height = edge + size - (Number.parseFloat(scrollPaddingBottom) || 0) - top;
    const bounds = item.getBoundingClientRect();
    if (placedIn || block === 'nearest') {
      const visible = placedIn?.getBoundingClientRect() ?? bounds;
      const above = Math.max(bounds.top, visible.top) - top;
      const below = Math.min(bounds.bottom, visible.bottom) - (top + height);
      // Content meant to be read from its start is shown as soon as its top is: it may be taller than the window.
      if (above < 0 || (block === 'start' && above < height)) return Math.min(above, 0);
      return Math.max(0, Math.min(above, below));
    }
    return block === 'start'
      ? bounds.top - (Number.parseFloat(scrollMarginTop) || 0) - top
      : bounds.top + bounds.height / 2 - (top + height / 2);
  };
  const root = document.documentElement;
  for (const parent of ancestors) {
    if (parent === document.scrollingElement || !/auto|scroll/.test(getComputedStyle(parent).overflowY)) continue;
    const top = parent.getBoundingClientRect().top + parent.clientTop;
    parent.scrollBy({ top: distance(parent, top, parent.clientHeight), behavior: 'instant' });
    placedIn ??= parent;
  }
  window.scrollBy({ top: distance(root, 0, root.clientHeight), behavior: 'instant' });
}

/** Takes the merchant to a control: opens the closed list it may sit in, brings it into view and focuses it. */
export function goToControl(control: HTMLElement | null | undefined): void {
  const list = control?.closest('details');
  if (list) list.open = true;
  scrollInPage(control, 'center');
  control?.focus({ preventScroll: true });
}

/** Brings a notice into view and focuses it, two frames later: a dialog that closes in this frame is gone by then. */
export function showAfterDialog(notice: () => HTMLElement | null): () => void {
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      const element = notice();
      scrollInPage(element, 'nearest');
      element?.focus({ preventScroll: true });
    });
  });
  return () => cancelAnimationFrame(frame);
}
