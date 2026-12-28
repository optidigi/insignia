import type { DesignerReport } from '@insignia/contracts';
import { type BrowserError, onOwnBrowserError } from '@insignia/contracts/browser-error';

declare global {
  /** The app proxy path of a server that counts, from its answer to the configuration read (buyer.ts). */
  var insigniaUsage: string | undefined;
}

/** A merchant's own look: the admin's preview (placement-customer-preview.mts) or the theme editor. A theme may have
 * changed the address since, so the one the page was opened with counts too. */
const merchant =
  [location.href, performance.getEntriesByType('navigation')[0]?.name].some((url) =>
    url?.endsWith('#insignia-preview'),
  ) || !!(window as { Shopify?: { designMode?: boolean } }).Shopify?.designMode;

/**
 * Tells our server one code about the use of the Designer, or the place of a crash (specification §13.3). No ID, product, cart, storage or
 * address goes with it. Returns at once, never throws and never tries again.
 */
function report(body: { code: DesignerReport } | { error: BrowserError }): void {
  if (merchant || !globalThis.insigniaUsage) return;
  try {
    fetch(`${globalThis.insigniaUsage}/v1/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // Shopify's storefront access gate needs its same-origin cookie.
      credentials: 'same-origin',
      // The page's address names the product.
      referrerPolicy: 'no-referrer',
      // The page may be leaving.
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

const reportUsage = (code: DesignerReport) => report({ code });

const LEFT = ['left_artwork', 'left_quantities', 'left_review'] as const;
/** The furthest step of the opening on screen; undefined while the Designer is closed or its end is reported. */
let furthest: number | undefined;
/** The cart is being written: only its answer says how the opening ends. */
let writing = false;
let closed = false;
/** The errors reported for the opening on screen. */
const errors = new Set<DesignerReport>();

/** One page shows one Designer at a time. Each opening ends once: added to the cart, or left. */
export const designerUsage = {
  shown(step: number) {
    closed = false;
    if (furthest === undefined) {
      errors.clear();
      reportUsage('opened');
    }
    furthest = Math.max(furthest ?? 0, step);
  },
  reached(step: number) {
    if (furthest !== undefined) furthest = Math.max(furthest, step);
  },
  crashed(error: BrowserError) {
    report({ error });
  },
  /** Each refused file counts; an error counts once per opening, however often it shows. */
  failed(code: DesignerReport) {
    if (furthest !== undefined && code.startsWith('error_')) {
      if (errors.has(code)) return;
      errors.add(code);
    }
    reportUsage(code);
  },
  left() {
    closed = writing;
    if (writing || furthest === undefined) return;
    reportUsage(LEFT[furthest] ?? 'left_review');
    furthest = undefined;
  },
  writing() {
    writing = true;
  },
  written(added: boolean) {
    writing = false;
    if (added && furthest !== undefined) {
      reportUsage('added_to_cart');
      furthest = undefined;
    } else if (closed) designerUsage.left();
  },
};

onOwnBrowserError(import.meta.url, designerUsage.crashed);
window.addEventListener('pagehide', () => {
  const step = furthest;
  if (step === undefined || writing) return;
  designerUsage.left();
  // Back from another page can show this one again as it was.
  window.addEventListener('pageshow', () => designerUsage.shown(step), { once: true });
});
