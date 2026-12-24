import { DRAWER } from './cart-focus';
import type * as cartLine from './cart-line';
import type { CartJsLine } from './cart-review';
import type { InsigniaBuyer } from './element';

const MARKER = 'insignia-cart-line-marker';
/** A tag name of its own: Horizon re-renders match children by tag name and would reuse a plain button as its own. */
const EDIT = 'insignia-cart-edit';
/** How long after the Designer closes the theme's new rows may still get the focus back. */
const RETURN_LIMIT_MS = 5000;

type Link = {
  button: HTMLButtonElement;
  href: string;
  /** The signed property of the cart line the row shows. Kept here, never written in the theme. */
  carrier?: string;
};

/** The text about what the last Add took out besides its own item, or nothing. It is there once. */
export function takeRemoved(texts: HTMLElement) {
  try {
    // Same key as buyer.ts cartJournal.
    const key = 'insignia-cart-removed-v1';
    const [count, name] = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    sessionStorage.removeItem(key);
    const text = count && texts.getAttribute(`removed-message${name ? '-named' : count > 1 ? '-many' : ''}`);
    return String(text || '')
      .replace('[count]', () => count.toLocaleString(document.documentElement.lang || undefined))
      .replace('[product]', () => name);
  } catch {
    return '';
  }
}
/**
 * What the theme's cart rows show for customized items: the text "Customized" right after the product title link, and
 * "Edit customization" after that. Loaded once the cart holds a customized item.
 */
export function createCartRows(input: {
  /** Handed over: importing it here would split the page's first scripts into one more file. */
  cartLine: Pick<typeof cartLine, 'isCustomized' | 'LINE' | 'shownLabel'>;
  /** Theme containers that list cart lines. */
  containers: string;
  labels: { customized: string; review: string; gone: string; edit: string };
  needsReview(line: CartJsLine): boolean;
  /** Checkout certainly refuses the line with this key, and nothing here can change that. */
  isGone(key: string): boolean;
  isShown(element: HTMLElement): boolean;
  /** The buyer is about to open the Designer. */
  prepare(): void;
  createBuyer(productId: string): InsigniaBuyer;
}) {
  const { isCustomized, LINE, shownLabel } = input.cartLine;
  const carrierOf = (line: CartJsLine) => {
    const carrier = line.properties?.[LINE];
    return typeof carrier === 'string' ? carrier : undefined;
  };
  const links = new Map<HTMLElement, Link>();
  /** Opens the Designer for the links. It stays outside the rows, so a theme that draws them again leaves it open. */
  let buyer: InsigniaBuyer | undefined;
  /** Which link gets the focus back, by its line and its place among the links to that line. */
  let returning: { carrier: string; index: number; until: number } | undefined;

  const shownLinks = (carrier: string) =>
    [...links.values()].filter((link) => link.carrier === carrier && input.isShown(link.button));

  function returnFocus() {
    if (!returning) return;
    const active = document.activeElement;
    if (performance.now() > returning.until || (active && active !== document.body)) {
      returning = undefined;
      return;
    }
    const found = shownLinks(returning.carrier);
    const link = found[returning.index] ?? found[0];
    if (!link) return;
    returning = undefined;
    link.button.focus();
  }

  function open(edit: HTMLElement, line: CartJsLine) {
    const link = links.get(edit);
    const carrier = link?.carrier;
    if (!link || !carrier || buyer?.inUse) return;
    edit.querySelector('[role=alert]')?.remove();
    const index = shownLinks(carrier).indexOf(link);
    if (buyer?.line !== carrier || !buyer.isConnected) {
      buyer?.remove();
      buyer = input.createBuyer(String(line.product_id));
      buyer.line = carrier;
      document.body.append(buyer);
    }
    const opened = buyer;
    opened.opener = link.button;
    opened.addEventListener(
      'insignia-designer-left',
      () => {
        const unavailable = opened.shadowRoot?.querySelector('[role=alert]');
        if (unavailable) edit.append(unavailable);
        ignoreHeldEscape();
        returning = { carrier, index, until: performance.now() + RETURN_LIMIT_MS };
        returnFocus();
      },
      { once: true },
    );
    const trigger = opened.querySelector<HTMLButtonElement>('button[slot="trigger"]');
    trigger?.style.setProperty('display', 'none', 'important');
    trigger?.click();
  }

  function createEdit() {
    const edit = document.createElement(EDIT);
    edit.style.display = 'block';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = input.labels.edit;
    // A link in the theme's own font and color, whatever the theme gives its buttons.
    button.style.cssText =
      'appearance:none;display:inline-block;width:auto;min-width:0;height:auto;min-height:0;margin:0;padding:.5em 0;border:0;border-radius:0;background:none;box-shadow:none;color:inherit;font:inherit;font-size:.875em;letter-spacing:inherit;text-transform:none;text-align:start;text-decoration:underline;text-underline-offset:.2em;overflow-wrap:anywhere;cursor:pointer';
    for (const event of ['pointerenter', 'focus', 'touchstart'])
      button.addEventListener(event, input.prepare, { passive: true });
    edit.append(button);
    return { edit, button };
  }

  /** The parts of the page that hold this title link and no other one: its row, from the inside out. */
  function* rowParts(title: Element, titles: Element[]) {
    for (let part = title.parentElement; part && !part.matches(input.containers); part = part.parentElement) {
      if (titles.some((other) => other !== title && part?.contains(other))) return;
      yield part;
    }
  }
  /** Shopify's keys of the variant's cart lines in a part of a row. */
  const keysIn = (html: string, variant: string) =>
    [...html.matchAll(/\b(\d+)(?::|%3A)([0-9a-f]{32})\b/gi)]
      .filter(([, id]) => id === variant)
      .map(([, id, sum]) => `${id}:${sum}`);

  /**
   * Whether the row names, by Shopify's key, a line that can't be ordered anymore. The key stands for the line's own
   * content, so this holds whatever happened to the cart since. No other sign is certain enough to say it.
   */
  function namesGone(title: Element, variant: string, titles: Element[]) {
    for (const part of rowParts(title, titles)) {
      const keys = keysIn(part.outerHTML, variant);
      if (keys.length) return keys.every(input.isGone);
    }
    return false;
  }

  /**
   * The cart line a theme's row names itself, by the line's key (Dawn, Horizon) or its number in the cart (`line=` in a
   * remove link, the quantity field). `null` when that isn't one line of the row's variant, `undefined` when the row
   * names none.
   */
  function namedLine(title: Element, variant: string, titles: Element[], items: CartJsLine[]) {
    for (const own of rowParts(title, titles)) {
      const html = own.outerHTML;
      const numbers = [
        ...[...html.matchAll(/[?&;]line=(\d+)/g)].map(([, number]) => number),
        ...[...own.querySelectorAll<HTMLElement>('[data-cart-line], [name="updates[]"][data-index]')].map(
          ({ dataset }) => dataset.cartLine ?? dataset.index,
        ),
      ];
      const found = [
        ...keysIn(html, variant).map((named) => items.find(({ key }) => key === named)),
        ...numbers.map((number) => items[Number(number) - 1]),
      ];
      if (!found.length) continue;
      const [line] = found;
      return line && String(line.variant_id) === variant && found.every((other) => other === line) ? line : null;
    }
    return;
  }

  /**
   * A row that names its cart line (`namedLine`) is that line's. When one contradicts the cart, no row of its
   * container is certain. Other rows go by cart order and variant: within one cart container the titled links to a
   * variant map to that variant's cart lines in order, unless the container lists its variants in another order. When
   * the theme shows a different number of rows, a variant is marked only if all its lines are customized. A line says
   * where its design is (`Customized: Front`) only when the row is certainly that line's: a wrong position is worse
   * than none. So a row drawn while the cart is read again (`current` is false) stays `Customized`, and with a
   * different number of rows unless every line says the same. More rows than lines can include one just removed. The
   * link needs the same certainty. While the cart is read again a row the theme left alone keeps its link, and a new
   * row keeps the link's space free.
   *
   * A row of a line that can't be ordered anymore says so instead and has no link (`namesGone`).
   *
   * No signed content is shown, and lines the theme does not link are left unmarked. Returns whether every customized
   * line has a link on the page itself: one in a slide-out cart may be out of sight.
   */
  function mark(items: CartJsLine[], current: boolean) {
    const texts = new Map<Element, string>();
    const edits = new Map<Element, CartJsLine | undefined>();
    if (items.some(isCustomized)) {
      const containers = new Set<Element>();
      for (const link of document.querySelectorAll('a[href*="variant="]')) {
        const container = link.closest(input.containers);
        if (container && !link.closest('insignia-cart-repair, .insignia-cart-review')) containers.add(container);
      }
      for (const container of containers) {
        const rows = new Map<string, HTMLAnchorElement[]>();
        const variants: string[] = [];
        for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href*="variant="]')) {
          // Image links repeat the title link without text; nested containers are handled on their own.
          if (link.closest(input.containers) !== container || !link.textContent?.trim()) continue;
          const variant = new URL(link.href, location.href).searchParams.get('variant');
          if (!variant) continue;
          rows.set(variant, [...(rows.get(variant) ?? []), link]);
          variants.push(variant);
        }
        const titles = [...rows.values()].flat();
        const named = new Map<Element, CartJsLine | null | undefined>();
        // While the cart is read again, `items` is older than the rows can be.
        if (current)
          for (const [variant, anchors] of rows)
            for (const anchor of anchors) named.set(anchor, namedLine(anchor, variant, titles, items));
        const contradicted = [...named.values()].includes(null);
        let at = 0;
        const ordered = variants.every((variant) => {
          at = items.findIndex((line, index) => index >= at && String(line.variant_id) === variant);
          return at >= 0;
        });
        for (const [variant, anchors] of rows) {
          const lines = items.filter((line) => String(line.variant_id) === variant);
          if (!lines.some(isCustomized)) continue;
          const matched =
            anchors.length === lines.length &&
            (!current ||
              (!contradicted &&
                ordered &&
                anchors.every((anchor, index) => (named.get(anchor) ?? lines[index]) === lines[index])));
          const allCustomized = lines.every(isCustomized);
          const same = (value: (line: CartJsLine) => unknown) =>
            matched || (!contradicted && anchors.length <= lines.length && new Set(lines.map(value)).size === 1);
          const labelled = current && same(shownLabel);
          const linked = current && same(carrierOf);
          anchors.forEach((anchor, index) => {
            const own = contradicted ? undefined : named.get(anchor);
            const line =
              own ?? (matched ? lines[index] : allCustomized ? (lines.find(input.needsReview) ?? lines[0]) : undefined);
            if (namesGone(anchor, variant, titles)) {
              texts.set(anchor, input.labels.gone);
              return;
            }
            if (!line || !isCustomized(line)) return;
            texts.set(
              anchor,
              input.needsReview(line)
                ? input.labels.review
                : ((own || labelled) && shownLabel(line)) || input.labels.customized,
            );
            if (!current || ((own || linked) && carrierOf(line))) edits.set(anchor, current ? line : undefined);
          });
        }
      }
    }
    for (const marker of document.querySelectorAll(`.${MARKER}`))
      if (!marker.previousElementSibling || !texts.has(marker.previousElementSibling)) marker.remove();
    const kept = new Set<Element>();
    const linkedLines = new Set<string>();
    for (const [anchor, text] of texts) {
      let marker = anchor.nextElementSibling as HTMLElement | null;
      if (!marker?.classList.contains(MARKER)) {
        marker = document.createElement('span');
        marker.className = MARKER;
        Object.assign(marker.style, {
          display: 'block',
          fontSize: '0.875em',
          marginBlockStart: '0.25rem',
          overflowWrap: 'anywhere',
        });
        anchor.after(marker);
      }
      if (marker.textContent !== text) marker.textContent = text;
      if (!edits.has(anchor)) continue;
      const line = edits.get(anchor);
      const { href } = anchor as HTMLAnchorElement;
      let edit = marker.nextElementSibling as HTMLElement | null;
      let link = edit ? links.get(edit) : undefined;
      if (!edit || !link) {
        const created = createEdit();
        edit = created.edit;
        link = { button: created.button, href };
        links.set(edit, link);
        marker.after(edit);
      }
      if (line) {
        const own = edit;
        link.carrier = carrierOf(line);
        link.button.onclick = () => open(own, line);
      } else if (link.href !== href) link.carrier = undefined;
      link.href = href;
      edit.style.visibility = link.carrier ? '' : 'hidden';
      // Every row has the same link: a screen reader also hears which product it is for.
      const name = `${input.labels.edit}: ${anchor.textContent?.trim().replace(/\s+/g, ' ')}`;
      if (link.button.getAttribute('aria-label') !== name) link.button.setAttribute('aria-label', name);
      kept.add(edit);
      if (link.carrier && edit.getClientRects().length && !edit.closest(DRAWER)) linkedLines.add(link.carrier);
    }
    for (const edit of document.querySelectorAll<HTMLElement>(EDIT)) if (!kept.has(edit)) edit.remove();
    for (const edit of links.keys()) if (!kept.has(edit)) links.delete(edit);
    returnFocus();
    return items.every((line) => !isCustomized(line) || linkedLines.has(carrierOf(line) ?? ''));
  }

  return {
    mark,
    clear() {
      mark([], true);
      buyer?.remove();
      buyer = undefined;
    },
  };
}

/**
 * The Escape that closed the Designer can still be down when the focus is back in the theme's cart drawer. Dawn closes
 * the drawer when that key is let go, Horizon when it repeats.
 */
function ignoreHeldEscape() {
  const handle = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    const again = event.type === 'keydown' && !event.repeat;
    if (!again) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (again || event.type === 'keyup') {
      window.removeEventListener('keydown', handle, true);
      window.removeEventListener('keyup', handle, true);
    }
  };
  window.addEventListener('keydown', handle, true);
  window.addEventListener('keyup', handle, true);
}
