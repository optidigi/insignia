import { BUYER_CART_ITEMS_QUERY, type BuyerCartItems } from '@insignia/contracts';
import { type AcceptedCart, advisoryFingerprint, cartJournal, createBuyerApi } from './buyer.ts';
import type { BuyerSessionStorage } from './buyer-session.ts';
import { createAjaxCartAdapter } from './cart.ts';
import { withLabel } from './cart-label.ts';
import { LINE, PREFIX_CHARS } from './cart-line.ts';
import type { CartJsLine, signedLine } from './cart-review.ts';

/** Signed record index of a v3 line carrier: the first tail byte after the shared prefix
 * (layout owner packages/cart-authorization/src/line-v3.ts). Presentation-side matching only. */
function lineIndex(carrier: unknown): number | undefined {
  if (typeof carrier !== 'string' || !/^[A-Za-z0-9_-]{259,483}$/.test(carrier)) return;
  try {
    const start = carrier.slice(PREFIX_CHARS, PREFIX_CHARS + 4);
    return atob(start.replace(/-/g, '+').replace(/_/g, '/')).charCodeAt(0);
  } catch {
    return;
  }
}

/**
 * One-step renewal of an expired signed cart set. The server decides renewability from the owned set
 * (cart-state) and renews from the stored accepted quote, re-running the full material comparison. Each
 * line carries its own authorization and quantity is not signed, so the renewed carriers replace the
 * current lines by signed index at the cart's current quantities; lines the buyer removed stay removed.
 * The vector goes through the Designer's verified cart adapter. `false` means the buyer must use the
 * Designer repair instead; no outcome here is purchase authority.
 */
type RenewalInput = {
  proxyBase: string;
  cartRoot: string;
  productId: string;
  country: string;
  marketId: string;
  /** This tab's cart journal. */
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  /** The session capability store; by default the one every tab shares. */
  sessionStore?: BuyerSessionStorage;
  fetchImpl?: typeof fetch;
};
/** The current cart and what the stored session's cart-state says about renewing it. */
async function readRenewal(input: RenewalInput) {
  const api = createBuyerApi({
    proxyBase: input.proxyBase,
    productId: input.productId,
    country: input.country,
    storage: input.sessionStore,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  const cart = createAjaxCartAdapter({
    root: input.cartRoot,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    journal: cartJournal(input.storage, input.cartRoot),
  });
  const baseline = await cart.read();
  const state = baseline.customized.length
    ? // An older server leaves `items` out, and may leave `renewable` out.
      await api.private<Partial<BuyerCartItems>>(`cart-state?${BUYER_CART_ITEMS_QUERY}`, {
        lines: baseline.customized,
      })
    : undefined;
  return { api, cart, baseline, state };
}
type StandingInput = RenewalInput & {
  /** Whether this browser holds a buyer session. Asking never creates one, and without one no item is its own. */
  session: boolean;
  /** Passed in by the theme's startup code, which holds it already: importing it here would split that code. */
  signedLine: typeof signedLine;
};
const goneLines = ({ baseline, state }: Awaited<ReturnType<typeof readRenewal>>) =>
  baseline.customized.filter(({ key }) => state?.items?.find((item) => item.key === key)?.state === 'gone');
/** Whether the server says that the item of this signed line can't be ordered anymore; without one, that none can. */
export async function isLineGone(input: RenewalInput, line?: string): Promise<boolean> {
  const read = await readRenewal(input);
  const asked = read.baseline.customized.filter(({ properties }) => !line || properties[LINE] === line);
  const gone = goneLines(read);
  return asked.length > 0 && asked.every((item) => gone.includes(item));
}
async function readStanding(input: StandingInput) {
  if (input.session) {
    const renewal = await readRenewal(input);
    const { cart, baseline, state } = renewal;
    const gone = goneLines(renewal);
    // Renew is offered only to the session that owns the set, when only its days are over (#340).
    return {
      cart,
      baseline,
      gone,
      renewable: state?.renewable === true && !!state.quoteId,
    };
  }
  const cart = createAjaxCartAdapter({
    root: input.cartRoot,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    journal: cartJournal(input.storage, input.cartRoot),
  });
  const baseline = await cart.read();
  // The signed days are the shop's: over in every time zone, checkout refuses the line anywhere.
  const over = Math.floor(Date.now() / 86400000) - 1;
  const gone = baseline.customized.filter(({ properties }) => {
    const signed = input.signedLine({ properties });
    return !!signed && signed.validThroughDay < over;
  });
  return { cart, baseline, gone, renewable: false };
}
/**
 * What the cart can say and offer about its customized items: `gone` counts those that can't be ordered, and `goneKeys`
 * are their lines.
 */
export async function cartStanding(input: StandingInput) {
  const { gone, renewable } = await readStanding(input);
  return {
    gone: gone.reduce((sum, { quantity }) => sum + quantity, 0),
    goneKeys: gone.map(({ key }) => key),
    renewable,
  };
}
/**
 * What the notice and its button say about them: the text names the variant when there is only one, and counts the items
 * otherwise.
 */
export function goneTexts(
  host: Element,
  lines: CartJsLine[],
  { gone, goneKeys }: { gone: number; goneKeys: string[] },
) {
  const item = gone === 1 ? lines.find(({ key }) => key === goneKeys[0]) : undefined;
  const title = item?.title || item?.product_title;
  const count = gone.toLocaleString(document.documentElement.lang || undefined);
  return {
    message: title
      ? (host.getAttribute('gone-message') ?? '[product] can’t be ordered anymore.').replace('[product]', () => title)
      : (host.getAttribute('gone-message-many') ?? '[count] items can’t be ordered anymore.').replace('[count]', count),
    remove:
      gone > 1
        ? (host.getAttribute('remove-label-many') ?? 'Remove [count] items').replace('[count]', count)
        : (host.getAttribute('remove-label') ?? 'Remove item'),
  };
}
let last: { cart: string; answer: ReturnType<typeof cartStanding> } | undefined;
/**
 * `cartStanding`, asked once while the cart stays as it is: a page reads its cart after every change a theme makes. A
 * new session asks anew, and so does a page the browser shows `again`, as with Back from checkout: it may be old. A
 * failed answer is forgotten, so the next time the page reads its cart it asks again.
 */
export function cartStandingOnce(input: StandingInput, lines: CartJsLine[], again: boolean) {
  const cart = JSON.stringify([input.session, lines]);
  if (!again && last?.cart === cart) return last.answer;
  const asked = { cart, answer: cartStanding(input) };
  last = asked;
  asked.answer.catch(() => {
    if (last === asked) last = undefined;
  });
  return asked.answer;
}
/** Takes only the items out that can't be ordered anymore, as the cart and the server say now. */
export async function removeGoneItems(input: StandingInput): Promise<boolean> {
  const { cart, baseline, gone } = await readStanding(input);
  if (!gone.length) return true;
  const keys = gone.map(({ key }) => key);
  if (!(await cart.remove(keys, baseline.fingerprint))) return false;
  window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
  return true;
}
export async function renewCartPrices(
  input: RenewalInput,
  /** Without a click: the expired set by its signed prefix, and what is asked right before the cart is written. */
  own?: { set: string; mayWrite(): boolean },
): Promise<boolean> {
  const { api, cart, baseline, state } = await readRenewal(input);
  // Another tab renewed or changed this cart meanwhile: the page only has to show it.
  if (own && !baseline.customized.some(({ properties }) => String(properties[LINE]).startsWith(own.set))) return true;
  if (state?.renewable !== true || !state.quoteId || !state.groups) return false;
  const renewed = await api.private<AcceptedCart>(`quotes/${state.quoteId}/renew`, {
    country: input.country,
    marketId: input.marketId,
    groups: state.groups,
    capacity: {
      ordinaryLineCount: baseline.ordinary.length,
      inputBytes: new TextEncoder().encode(JSON.stringify(baseline.items)).byteLength,
    },
    idempotencyKey: crypto.randomUUID(),
  });
  const byIndex = new Map(renewed.buckets.map((bucket) => [lineIndex(bucket.properties[LINE]), bucket]));
  // A discount can split one signed line into several cart lines with the byte-identical carrier (CART-LINE-V3.md,
  // split lines): its parts renew together as one line of their summed quantity, which the discount may split again.
  const buckets: AcceptedCart['buckets'] = [];
  const parts = new Map<number, { line: (typeof baseline.customized)[number]; bucket: (typeof buckets)[number] }>();
  for (const line of baseline.customized) {
    const index = lineIndex(line.properties[LINE]);
    const renewedLine = index === undefined ? undefined : byIndex.get(index);
    // A line without a renewed carrier for its signed index (or for another variant) needs the buyer's review.
    if (index === undefined || !renewedLine || renewedLine.variantId !== line.variantId) return false;
    const first = parts.get(index);
    if (first) {
      // Another line on the same index is only a part of a split line if it is the same line in every other respect.
      if (
        first.line.properties[LINE] !== line.properties[LINE] ||
        first.line.variantId !== line.variantId ||
        first.line.sellingPlan !== line.sellingPlan
      )
        return false;
      first.bucket.quantity += line.quantity;
      continue;
    }
    const bucket = { variantId: line.variantId, quantity: line.quantity, properties: renewedLine.properties };
    parts.set(index, { line, bucket });
    buckets.push(bucket);
  }
  // The design is the same, so each line keeps its readable label.
  const labelled = [...parts.values()].map(({ line, bucket }) => ({
    ...bucket,
    properties: withLabel(bucket.properties, baseline.shown.get(line.key)?.label),
  }));
  const applied = await cart.apply(labelled, { expectedFingerprint: baseline.fingerprint, mayWrite: own?.mayWrite });
  // late_effects_possible only repeats that an earlier unknown write was retired by explicit repair.
  if (applied.status !== 'applied' || !applied.cart) {
    // Unless the cart was busy or just changed, the button would end the same way.
    if (own && applied.status === 'review_required' && applied.reason !== 'busy' && applied.reason !== 'cart_changed')
      throw new Error('Cart not renewed');
    return false;
  }
  await api
    .confirmCartApplication(renewed.applicationId, {
      fingerprint: await advisoryFingerprint(applied.cart.fingerprint),
      vector: buckets,
    })
    .catch(() => {});
  window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
  return true;
}
/** What the notice's button does. */
export const settleCart = (input: StandingInput, gone?: number) => (gone ? removeGoneItems : renewCartPrices)(input);
/** After this long without a result the cart page says what is going on. */
const SLOW_MS = 2_000;
/** The longest a renewal may take before it writes to the cart. */
const LIMIT_MS = 15_000;
const TRIED = 'insignia-cart-renewed-v1';
/** A set is renewed without a click once per tab, and never two sets within a minute, so a page can't keep reloading. */
function tried(storage: RenewalInput['storage'], set: string, mark = false): boolean {
  try {
    const { sets, at } = JSON.parse(storage.getItem(TRIED) ?? '{"sets":[],"at":0}');
    if (sets.includes(set) || Math.abs(Date.now() - at) < 60_000) return true;
    if (mark) storage.setItem(TRIED, JSON.stringify({ sets: [...sets.slice(-9), set], at: Date.now() }));
    return false;
  } catch {
    return true;
  }
}
/** The server's own no. Anything else, such as no answer, may go well with the button. */
function isRefusal(error: { status?: unknown; code?: unknown } | undefined) {
  const status = Number(error?.status);
  return status >= 400 && status < 500 && status !== 408 && status !== 429 && error?.code !== 'BUSY';
}
/**
 * Renews the prices of a cart the buyer just opened, without a click, and loads the page again. Otherwise it answers
 * whether the server or the cart refused, which needs the buyer's review; after anything else the buyer can use the
 * button.
 *
 * Theme controls name a cart line by its place or key, and leaving halfway would keep both sets in the cart. So before
 * the first write any click or change by the buyer, or leaving the page, stops the renewal; from then on the page takes
 * no clicks until it loads again or the renewal has ended.
 */
export async function renewOnOpen(input: StandingInput, lines: CartJsLine[], slow: () => void): Promise<boolean> {
  const set = lines.map((line) => input.signedLine(line)?.prefix).find(Boolean);
  const { storage } = input;
  const inUse = [...document.querySelectorAll<HTMLElement & { inUse?: boolean }>('insignia-buyer')].some(
    (buyer) => buyer.inUse,
  );
  // The theme may still be sending what the buyer changed a moment ago.
  if (!set || inUse || navigator.userActivation?.isActive || tried(storage, set)) return false;
  // A prerendered page or a background tab waits until the buyer sees it.
  while (document.visibilityState === 'hidden')
    await new Promise((resolve) => document.addEventListener('visibilitychange', resolve, { once: true }));
  if (tried(storage, set, true)) return false;
  const stop = new AbortController();
  let writing = false;
  const touched = (event: Event) => {
    if (!event.isTrusted) return;
    if (!writing) return stop.abort();
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const left = () => stop.abort();
  const events = ['click', 'submit', 'input', 'change'];
  for (const name of events) window.addEventListener(name, touched, true);
  window.addEventListener('beforeunload', left);
  const waiting = setTimeout(slow, SLOW_MS);
  const limit = setTimeout(left, LIMIT_MS);
  const renew = () =>
    renewCartPrices(input, {
      set,
      mayWrite: () => {
        writing = !stop.signal.aborted;
        return writing;
      },
    });
  let refused = false;
  const renewed = await Promise.race([
    // One tab at a time: the next one finds the cart renewed.
    navigator.locks ? navigator.locks.request('insignia-cart-renewal', { signal: stop.signal }, renew) : renew(),
    new Promise<false>((resolve) => stop.signal.addEventListener('abort', () => writing || resolve(false))),
  ]).catch((error) => {
    refused = writing || isRefusal(error);
    return false;
  });
  clearTimeout(waiting);
  clearTimeout(limit);
  if (renewed) {
    // The cart changed: the page takes no clicks, and nothing else happens here, until it is loaded again.
    writing = true;
    location.reload();
    return new Promise(() => {});
  }
  for (const name of events) window.removeEventListener(name, touched, true);
  window.removeEventListener('beforeunload', left);
  // Checkout may be loading, or the theme changing the cart: no message flashes up meanwhile.
  if (stop.signal.aborted) await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
  return refused;
}
