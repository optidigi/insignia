/** How long after a removed line the theme's re-renders may still take the focus away. */
const RESTORE_LIMIT_MS = 5000;

type Place = {
  target: HTMLElement;
  container: Element | null;
  sectionId?: string;
  row: number;
  rows: number;
  lines: number;
};

/**
 * A theme that re-renders its cart after a line is removed also removes the control the shopper just used, and the
 * keyboard then starts at the top of the page again. When nothing else took the focus, it goes to the line that took the
 * removed one's place, or to the empty cart's heading. A theme that sets the focus itself is left alone.
 */
export function trackCartFocus(cartLines: string, isShown: (element: HTMLElement) => boolean) {
  let place: Place | undefined;
  let until = 0;
  /** The product title links, one per cart row (as markCustomizedLines finds them). */
  const titles = (container: Element | null) =>
    [...(container?.querySelectorAll<HTMLElement>('a[href*="variant="]') ?? [])].filter(
      (link) => link.textContent?.trim() && link.closest(cartLines) === container,
    );
  function entered(target: HTMLElement, lines: number) {
    const container = target.closest(cartLines);
    if (!container) return;
    const links = titles(container);
    const before = links.filter(
      (link) => link === target || link.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    place = {
      target,
      container,
      sectionId: container.closest('.shopify-section')?.id,
      row: Math.max(0, before.length - 1),
      rows: links.length,
      lines,
    };
  }
  function restore() {
    if (!place || performance.now() > until) return;
    // Someone has the focus, or the theme has yet to render the removal.
    if (document.activeElement && document.activeElement !== document.body) return;
    const { sectionId, row, lines } = place;
    const container = place.container?.isConnected
      ? place.container
      : (sectionId && document.getElementById(sectionId)?.querySelector(cartLines)) || null;
    const links = titles(container);
    if (place.target.isConnected && isShown(place.target) && links.length >= place.rows) return;
    const next = links.filter(isShown);
    let target: HTMLElement | undefined = next[Math.min(row, next.length - 1)];
    // Rows are gone while the cart still has lines: the theme is between two renders.
    if (!target && lines > 0) return;
    if (!target)
      for (const scope of [
        container,
        sectionId && document.getElementById(sectionId),
        document.querySelector('main'),
      ]) {
        if (!scope) continue;
        const shown = (selector: string) => [...scope.querySelectorAll<HTMLElement>(selector)].find(isShown);
        target = shown('h1, h2, h3, [role="heading"]') ?? shown('a[href], button');
        if (target) break;
      }
    if (!target) return;
    if (target.tabIndex < 0) target.tabIndex = -1;
    // A later re-render may take this element away as well.
    place = { ...place, target, container, rows: links.length };
    target.focus();
  }
  return {
    /** Focus entered a cart row, while the cart had this many lines. */
    entered,
    /** The cart was read again. */
    changed(lines: number) {
      if (place && lines < place.lines) until = performance.now() + RESTORE_LIMIT_MS;
      if (place) place.lines = lines;
      restore();
    },
    restore,
  };
}
