import { isCustomized, LINE, PREFIX_CHARS } from './cart-line.ts';

/** A line of Shopify's `cart.js`. */
export type CartJsLine = {
  product_id?: number;
  variant_id?: number;
  quantity?: number;
  original_price?: number;
  properties?: Record<string, unknown>;
};

/** A per-line v3 carrier decoded for presentation only. Layout owner: packages/cart-authorization/src/line-v3.ts
 * (113-byte header, 64-byte signature, 17-byte record: u8 index, u64 variant, u64 unit minor; then the proof).
 * Nothing is verified here: Shopify Functions remain the price/checkout authority. */
type SignedLine = {
  prefix: string;
  unitMinor: bigint;
  exponent: number;
  currency: string;
  country: string;
  marketId: string;
  validThroughDay: number;
};
function signedLine(carrier: unknown): SignedLine | undefined {
  if (typeof carrier !== 'string' || !/^[A-Za-z0-9_-]{259,472}$/.test(carrier)) return;
  try {
    const bytes = Uint8Array.from(atob(carrier.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
    const count = bytes[60] ?? 0;
    const depth = bytes[61] ?? 0;
    if (ascii(0, 4) !== 'ISG3' || bytes[4] !== 3 || count < 1 || count > 32 || depth > 5) return;
    if (bytes.length !== 194 + 32 * depth || (bytes[177] ?? 255) >= count) return;
    const view = new DataView(bytes.buffer);
    return {
      prefix: carrier.slice(0, PREFIX_CHARS),
      unitMinor: view.getBigUint64(186),
      currency: ascii(62, 65),
      exponent: bytes[65] ?? 0,
      country: ascii(66, 68),
      marketId: view.getBigUint64(68).toString(),
      validThroughDay: view.getUint32(76),
    };
  } catch {
    return;
  }
}

const marketNumber = (id: string) => id.replace(/^gid:\/\/shopify\/Market\//, '');

/** One signed set (its shared prefix) and the other country or Market the buyer shops in now. */
export type CartMove = { set: string; country: string; marketId: string };
/**
 * The cart's lines are one signed set, accepted in another country or Market but in the cart's currency. The server
 * may then sign the same offer for the new country without the Designer, if every price there is the same.
 */
export function cartMove(
  lines: CartJsLine[],
  { currency, country, marketId }: { currency?: string; country?: string; marketId?: string },
): CartMove | undefined {
  const [first, ...others] = lines.map((line) => signedLine(line.properties?.[LINE]));
  if (!first || !country || !marketId || first.currency !== currency) return;
  if (others.some((line) => line?.prefix !== first.prefix)) return;
  if (first.country === country && first.marketId === marketNumber(marketId)) return;
  return { set: first.prefix, country, marketId };
}

export type CartReviewReason = 'changed' | 'context' | 'expired' | 'company';
/**
 * Why designed lines no longer carry their signed prices, for presentation only. Native quantity changes and
 * removed lines are never a reason: each v3 line carries its own authorization and quantity is not signed.
 * - `company`: the customer buys for a company (Shopify B2B). Checkout refuses every designed line then, whatever its
 *   observed price, and signing again cannot help;
 * - `context`: cart currency or the storefront country/Market differs from the signed context;
 * - `expired`: the shared valid-through day may have passed. The day is shop-local and the browser cannot know
 *   the shop zone, so this only excludes sets that are certainly still valid (any zone is within one day of
 *   UTC). The server decides renewal;
 * - `changed`: anything else (an undecodable or legacy v2 line, mixed sets, a different observed unit price).
 */
export function cartReviewReason(
  lines: CartJsLine[],
  context: { currency?: string; country?: string; marketId?: string; companyBuyer?: boolean },
  utcDay = Math.floor(Date.now() / 86400000),
): CartReviewReason | undefined {
  if (context.companyBuyer && lines.length) return 'company';
  const signed = lines.map((line) => signedLine(line.properties?.[LINE]));
  const prefix = signed[0]?.prefix;
  // Checkout accepts one signed set per cart, so lines from different sets need review too.
  const oneSet = signed.every((line) => line?.prefix === prefix);
  if (oneSet && !lines.some(customizedLineNeedsReview)) return;
  const market = context.marketId && marketNumber(context.marketId);
  if (
    signed.some(
      (header) =>
        header &&
        ((!!context.currency && header.currency !== context.currency) ||
          (!!context.country && header.country !== context.country) ||
          (!!market && header.marketId !== market)),
    )
  )
    return 'context';
  const day = signed[0]?.validThroughDay;
  return oneSet && day !== undefined && day <= utcDay ? 'expired' : 'changed';
}

/** Shopify's `cart.js` gives every amount in hundredths, whatever the currency's decimals: ¥1500 is 150000. A price
 * with a third decimal (KWD 1.505) doesn't fit, so less than one hundredth apart counts as the same there. This only
 * decides whether to show a notice: checkout compares the exact price. */
function samePrice(hundredths: number | undefined, signed: SignedLine): boolean {
  if (hundredths === undefined || !Number.isInteger(hundredths)) return false;
  if (signed.exponent !== 3) return BigInt(hundredths) * 10n ** BigInt(signed.exponent) === signed.unitMinor * 100n;
  const apart = BigInt(hundredths) * 10n - signed.unitMinor;
  return -10n < apart && apart < 10n;
}

/** A designed line no longer shows its signed customization price (quantity is never compared). */
export function customizedLineNeedsReview(line: CartJsLine): boolean {
  if (!isCustomized(line)) return false;
  const signed = signedLine(line.properties?.[LINE]);
  return !signed || !samePrice(line.original_price, signed);
}
