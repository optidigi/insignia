import type { DesignerPageReport, DesignerReport } from '@insignia/contracts';
import { type BrowserError, onOwnBrowserError } from '@insignia/contracts/browser-error';

declare global {
  /** The app proxy path of a server that counts, from its answer to the configuration read (buyer.ts). */
  var insigniaUsage: string | undefined;
  /** That server also takes the details: the device, the language and what was used. */
  var insigniaUsageDetails: boolean | undefined;
}

/** A merchant's own look: the admin's preview (placement-customer-preview.mts) or the theme editor. A theme may have
 * changed the address since, so the one the page was opened with counts too. */
const merchant =
  [location.href, performance.getEntriesByType('navigation')[0]?.name].some((url) =>
    url?.endsWith('#insignia-preview'),
  ) || !!(window as { Shopify?: { designMode?: boolean } }).Shopify?.designMode;

/**
 * Tells our server one code about the use of the Designer with a few details from closed lists, or the place of a
 * crash (docs/architecture/usage-statistics.md). No ID, product, cart, storage or address goes with it. Returns
 * at once, never throws and never tries again.
 */
function report(body: DesignerPageReport | { error: BrowserError }): void {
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

type Opened = Extract<DesignerPageReport, { code: 'opened'; device: unknown }>;
type Ended = Extract<DesignerPageReport, { used: unknown }>;
/** As `SITE_PHONE`, whose file would bring its whole library along. An iPad counts as a computer. */
const device = /Mobi|Android/.test(navigator.userAgent) ? 'phone' : 'computer';

let timed = false;
/** From the press on Customize (element.tsx). Only a page's first opening, and none after a failed one: a retry isn't
 * a slow opening. */
function openingTime(): Opened['took'] {
  const pressed = performance.getEntriesByName('insignia-customize').at(-1);
  if (timed || !pressed) return undefined;
  const took = performance.now() - pressed.startTime;
  return took < 2000 ? 'under_2s' : took <= 5000 ? '2_to_5s' : 'over_5s';
}

const LEFT = ['left_artwork', 'left_quantities', 'left_review'] as const;
/** The furthest step of the opening on screen; undefined while the Designer is closed or its end is reported. */
let furthest: number | undefined;
/** The cart is being written: only its answer says how the opening ends. */
let writing = false;
let closed = false;
/** The errors reported for the opening on screen. */
const errors = new Set<DesignerReport>();
/** What the shopper met or used in the opening on screen. */
const used = new Set<Ended['used'][number]>();
type Opening = Pick<Opened, 'language' | 'from'> & { lowResolution: boolean };
let opening: Opening | undefined;

function end(code: Ended['code']) {
  report(globalThis.insigniaUsageDetails ? { code, device, used: [...used] } : { code });
  furthest = undefined;
}

/** One page shows one Designer at a time. Each opening ends once: added to the cart, or left. */
export const designerUsage = {
  shown(step: number, next: Opening) {
    closed = false;
    opening = next;
    if (furthest === undefined) {
      errors.clear();
      used.clear();
      const { language, from } = next;
      report(
        globalThis.insigniaUsageDetails
          ? { code: 'opened', device, language, took: openingTime(), from }
          : { code: 'opened' },
      );
      timed = true;
    }
    furthest = Math.max(furthest ?? 0, step);
    if (next.lowResolution) used.add('low_resolution');
  },
  used(option: Ended['used'][number]) {
    if (furthest !== undefined) used.add(option);
  },
  reached(step: number) {
    if (furthest !== undefined) furthest = Math.max(furthest, step);
  },
  crashed(error: BrowserError) {
    report({ error });
  },
  /** Each refused file counts; an error counts once per opening, however often it shows. */
  failed(code: DesignerReport) {
    if (code === 'error_open_failed') timed = true;
    if (furthest !== undefined && code.startsWith('error_')) {
      if (errors.has(code)) return;
      errors.add(code);
    }
    report({ code });
  },
  left() {
    closed = writing;
    if (writing || furthest === undefined) return;
    end(LEFT[furthest] ?? 'left_review');
  },
  writing() {
    writing = true;
  },
  written(added: boolean) {
    writing = false;
    if (added && furthest !== undefined) end('added_to_cart');
    else if (closed) designerUsage.left();
  },
};

onOwnBrowserError(import.meta.url, designerUsage.crashed);
window.addEventListener('pagehide', () => {
  const step = furthest;
  const shown = opening && {
    ...opening,
    from: opening.from === 'cart' ? opening.from : undefined,
    lowResolution: used.has('low_resolution'),
  };
  if (step === undefined || !shown || writing) return;
  designerUsage.left();
  // Back from another page can show this one again as it was.
  window.addEventListener('pageshow', () => designerUsage.shown(step, shown), { once: true });
});
