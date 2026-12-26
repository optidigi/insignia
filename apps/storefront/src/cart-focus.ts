const RESTORE_LIMIT_MS = 5000;

export const DRAWER = 'dialog, [role="dialog"], [aria-modal="true"], cart-drawer, .cart-drawer, .drawer';

type Place = {
  target: HTMLElement;
  container: Element | null;
  regions: Element[];
  row: number;
  rows: number;
  lines: number;
};

/**
 * A theme re-rendering its cart after a removal drops the focus to the top of the page; this
 * restores it unless the theme sets focus itself.
 */
export function trackCartFocus(cartLines: string, isShown: (element: HTMLElement) => boolean) {
  let place: Place | undefined;
  let until = 0;
  const titles = (container: Element | null) =>
    [...(container?.querySelectorAll<HTMLElement>('a[href*="variant="]') ?? [])].filter(
      (link) => link.textContent?.trim() && link.closest(cartLines) === container,
    );
  const current = (region: Element) => {
    if (region.isConnected) return region;
    if (region.id) return document.getElementById(region.id);
    return region.localName.includes('-') ? document.querySelector(region.localName) : null;
  };
  function entered(target: HTMLElement, lines: number) {
    const container = target.closest(cartLines);
    if (!container) return;
    const links = titles(container);
    const before = links.filter(
      (link) => link === target || link.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const regions: Element[] = [];
    for (let drawer = container.closest(DRAWER); drawer; drawer = drawer.parentElement?.closest(DRAWER) ?? null)
      regions.push(drawer);
    const section = container.closest('.shopify-section') ?? container.closest('main');
    if (!regions.length && section) regions.push(section);
    place = {
      target,
      container,
      regions,
      row: Math.max(0, before.length - 1),
      rows: links.length,
      lines,
    };
  }
  function restore() {
    if (!place || performance.now() > until) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    const { row, lines } = place;
    const region = place.regions.map(current).find((found) => found);
    const container = place.container?.isConnected
      ? place.container
      : ([...(region?.querySelectorAll(cartLines) ?? [])].find((found) => titles(found).length) ?? null);
    const links = titles(container);
    if (place.target.isConnected && isShown(place.target) && links.length >= place.rows) return;
    const next = links.filter(isShown);
    let target: HTMLElement | undefined = next[Math.min(row, next.length - 1)];
    // Rows gone while the cart still has lines: the theme is between two renders.
    if (!target && lines > 0) return;
    if (!target)
      for (const scope of [container, region]) {
        if (!scope) continue;
        const shown = (selector: string) => [...scope.querySelectorAll<HTMLElement>(selector)].find(isShown);
        target = shown('h1, h2, h3, [role="heading"]') ?? shown('a[href], button');
        if (target) break;
      }
    if (!target) return;
    if (target.tabIndex < 0) target.tabIndex = -1;
    place = { ...place, target, container, rows: links.length };
    const { top, bottom } = target.getBoundingClientRect();
    target.focus({ preventScroll: top >= 0 && bottom <= innerHeight });
  }
  return {
    entered,
    changed(lines: number) {
      if (place && lines < place.lines) until = performance.now() + RESTORE_LIMIT_MS;
      if (place) place.lines = lines;
      restore();
    },
    restore,
  };
}
