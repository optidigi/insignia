import { type AcceptedCart, advisoryFingerprint, cartJournal, createBuyerApi, type DesiredGroup } from './buyer.ts';
import type { BuyerSessionStorage } from './buyer-session.ts';
import { type CartLine, createAjaxCartAdapter } from './cart.ts';
import { LINE, PREFIX_CHARS } from './cart-line.ts';
import type { CartMove } from './cart-move.ts';

/** Signed record index of a v3 line carrier: the first tail byte after the shared prefix
 * (layout owner packages/cart-authorization/src/line-v3.ts). Presentation-side matching only. */
function lineIndex(carrier: unknown): number | undefined {
  if (typeof carrier !== 'string' || !/^[A-Za-z0-9_-]{259,472}$/.test(carrier)) return;
  try {
    const start = carrier.slice(PREFIX_CHARS, PREFIX_CHARS + 4);
    return atob(start.replace(/-/g, '+').replace(/_/g, '/')).charCodeAt(0);
  } catch {
    return;
  }
}

/**
 * One-step renewal of a signed cart set that expired, or that was accepted in another country or Market. The server
 * decides renewability from the owned set (cart-state) and renews from the stored accepted quote, re-running the full
 * material comparison. Each line carries its own authorization and quantity is not signed, so the renewed carriers
 * replace the current lines by signed index at the cart's current quantities; lines the buyer removed stay removed.
 * The vector goes through the Designer's verified cart adapter. `false` means the buyer must use the
 * Designer repair instead; no outcome here is purchase authority.
 */
type RenewalInput = {
  proxyBase: string;
  cartRoot: string;
  productId: string;
  country: string;
  marketId: string;
  /** The set to sign for this country; without it only an expired set is renewed. */
  move?: CartMove;
  /** This tab's cart journal. */
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  /** The session capability store; by default the one every tab shares. */
  sessionStore?: BuyerSessionStorage;
  fetchImpl?: typeof fetch;
  /** Ends the wait for another tab and starts nothing new once it aborts; a cart write under way is finished. */
  signal?: AbortSignal;
  /** Called right before the first cart write. */
  writing?: () => void;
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
    ? await api.private<{ groups: DesiredGroup[]; quoteId?: string; renewable?: boolean }>('cart-state', {
        lines: baseline.customized,
      })
    : undefined;
  // The server names the quote only when this session owns every line's one set; renewing compares every price.
  const quoteId = state?.renewable === true || input.move ? state?.quoteId : undefined;
  return { api, cart, baseline, groups: state?.groups, quoteId };
}
/**
 * Whether this browser's session can renew the cart's set: it owns the set, and only the validity lapsed or the
 * country or Market changed. Asked before the button is offered, so a session that cannot renew never sees it (#340).
 */
export async function cartRenewable(input: RenewalInput): Promise<boolean> {
  return !!(await readRenewal(input)).quoteId;
}
/** Nobody refused: the server, the network or the cart could not answer, so the same try may succeed later. */
export function renewalMayPass(error: unknown): boolean {
  const { status, code, reason } = error as { status?: number; code?: string; reason?: string };
  return status === undefined || status >= 500 || code === 'BUSY' || (status === 429 && reason !== 'SESSION_QUOTA');
}
const setOf = (line: { properties: Record<string, unknown> } | undefined) =>
  String(line?.properties[LINE] ?? '').slice(0, PREFIX_CHARS);
/** One tab renews at a time, so a second tab sees the first one's result instead of signing its own set. */
export function renewCartPrices(input: RenewalInput): Promise<boolean> {
  const run = () => renew(input);
  if (!navigator.locks) return run();
  // A browser can suspend the other tab halfway, which then keeps the lock: `signal` ends the wait.
  return navigator.locks.request('insignia-cart-renewal', input.signal ? { signal: input.signal } : {}, run);
}
async function renew(input: RenewalInput): Promise<boolean> {
  const { api, cart, baseline, groups, quoteId } = await readRenewal(input);
  // Another tab replaced or removed the set meanwhile: showing the cart again is all that is left to do.
  if (input.move && !baseline.customized.some((line) => setOf(line) === input.move?.set)) return true;
  if (!quoteId) return false;
  input.signal?.throwIfAborted();
  const renewed = await api.private<AcceptedCart>(`quotes/${quoteId}/renew`, {
    country: input.country,
    marketId: input.marketId,
    groups,
    capacity: {
      ordinaryLineCount: baseline.ordinary.length,
      inputBytes: new TextEncoder().encode(JSON.stringify(baseline.items)).byteLength,
    },
    idempotencyKey: crypto.randomUUID(),
  });
  let current = baseline;
  for (let attempt = 0; ; attempt++) {
    const buckets = renewedLines(current.customized, renewed.buckets);
    if (!buckets) return false;
    const applied = await cart.apply(buckets, {
      expectedFingerprint: current.fingerprint,
      startWriting: () => {
        if (input.signal?.aborted) return false;
        input.writing?.();
        return true;
      },
    });
    // late_effects_possible only repeats that an earlier unknown write was retired by explicit repair.
    if (applied.status === 'applied' && applied.cart) {
      await api
        .confirmCartApplication(renewed.applicationId, {
          fingerprint: await advisoryFingerprint(applied.cart.fingerprint),
          vector: buckets,
        })
        .catch(() => {});
      window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
      return true;
    }
    // The buyer or the theme changed the cart before anything was written: the same carriers fit its new quantities,
    // as long as the lines are still the set that was renewed.
    if (applied.reason === 'cart_changed' && applied.cart && attempt < 2) {
      if (applied.cart.customized.some((line) => setOf(line) !== setOf(baseline.customized[0]))) return false;
      current = applied.cart;
      continue;
    }
    if (applied.reason && ['busy', 'cart_changed', 'cart_unavailable'].includes(applied.reason))
      throw new Error('The cart is busy');
    return false;
  }
}
/** The cart's own lines at their own quantities with the renewed carriers; undefined when a line has none. */
function renewedLines(lines: CartLine[], renewed: AcceptedCart['buckets']): AcceptedCart['buckets'] | undefined {
  const byIndex = new Map(renewed.map((bucket) => [lineIndex(bucket.properties[LINE]), bucket]));
  // A discount can split one signed line into several cart lines with the byte-identical carrier (CART-LINE-V3.md,
  // split lines): its parts renew together as one line of their summed quantity, which the discount may split again.
  const buckets: AcceptedCart['buckets'] = [];
  const parts = new Map<number, { line: CartLine; bucket: (typeof buckets)[number] }>();
  for (const line of lines) {
    const index = lineIndex(line.properties[LINE]);
    const renewedLine = index === undefined ? undefined : byIndex.get(index);
    // A line without a renewed carrier for its signed index (or for another variant) needs the buyer's review.
    if (index === undefined || !renewedLine || renewedLine.variantId !== line.variantId) return;
    const first = parts.get(index);
    if (first) {
      // Another line on the same index is only a part of a split line if it is the same line in every other respect.
      if (
        first.line.properties[LINE] !== line.properties[LINE] ||
        first.line.variantId !== line.variantId ||
        first.line.sellingPlan !== line.sellingPlan
      )
        return;
      first.bucket.quantity += line.quantity;
      continue;
    }
    const bucket = { variantId: line.variantId, quantity: line.quantity, properties: renewedLine.properties };
    parts.set(index, { line, bucket });
    buckets.push(bucket);
  }
  return buckets;
}
