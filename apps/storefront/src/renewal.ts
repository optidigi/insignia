import { BUYER_CART_ITEMS_QUERY, type BuyerCartItems } from '@insignia/contracts';
import { type AcceptedCart, advisoryFingerprint, cartJournal, createBuyerApi } from './buyer.ts';
import type { BuyerSessionStorage } from './buyer-session.ts';
import { createAjaxCartAdapter } from './cart.ts';
import { withLabel } from './cart-label.ts';
import { LEGACY_QUOTE, LINE, PREFIX_CHARS } from './cart-line.ts';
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
/** What the notice says about them: it names the product when there is only one, and counts the items otherwise. */
export function goneMessage(
  host: Element,
  lines: CartJsLine[],
  { gone, goneKeys }: { gone: number; goneKeys: string[] },
) {
  const titles = lines.filter(({ key }) => key && goneKeys.includes(key)).map((line) => line.product_title);
  const [title] = titles;
  return title && titles.every((other) => other === title)
    ? (host.getAttribute('gone-message') ?? '[product] can’t be ordered anymore. Remove it to check out.').replace(
        '[product]',
        () => title,
      )
    : (
        host.getAttribute('gone-message-many') ??
        '[count] customized items can’t be ordered anymore. Remove them to check out.'
      ).replace('[count]', gone.toLocaleString(document.documentElement.lang || undefined));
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
export async function renewCartPrices(input: RenewalInput): Promise<boolean> {
  const { api, cart, baseline, state } = await readRenewal(input);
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
  const applied = await cart.apply(labelled, { expectedFingerprint: baseline.fingerprint });
  // late_effects_possible only repeats that an earlier unknown write was retired by explicit repair.
  if (applied.status !== 'applied' || !applied.cart) return false;
  await api
    .confirmCartApplication(renewed.applicationId, {
      fingerprint: await advisoryFingerprint(applied.cart.fingerprint),
      vector: buckets,
    })
    .catch(() => {});
  window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
  return true;
}
/**
 * Harmless cleanup of a leftover historical v2 cart-level quote attribute once no designed line remains.
 * v3 writes no cart attribute (each line carries its own authorization) and checkout ignores this one;
 * it is cleared only so stale protocol data does not linger. An unresolved Insignia operation in this tab
 * keeps the cart untouched for its own recovery.
 */
export function clearStaleQuote(cartRoot: string, signal: AbortSignal) {
  try {
    // Same key as buyer.ts cartJournal.
    if (sessionStorage.getItem('insignia-cart-unresolved-v2') === '1') return;
  } catch {
    return;
  }
  void fetch(`${cartRoot}cart/update.js`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ attributes: { [LEGACY_QUOTE]: '' } }),
    signal,
  }).catch(() => {});
}
