import { isCustomized, LINE, PREFIX_CHARS } from './cart-line.ts';

/** A line of Shopify's `cart.js`. */
export type CartJsLine = {
  key?: string;
  product_id?: number;
  variant_id?: number;
  product_title?: string;
  quantity?: number;
  original_price?: number;
  properties?: Record<string, unknown>;
};

/** A per-line v3 carrier decoded for presentation only. Layout owner: packages/cart-authorization/src/line-v3.ts
 * (113-byte header, 64-byte signature, record: u8 index, u64 variant, u64 unit minor and, unless flags is 0,
 * u64 base price; then the proof). With flags 3 the header's Market is the company location the set was priced for.
 * Nothing is verified here: Shopify Functions remain the price/checkout authority. */
type SignedLine = {
  prefix: string;
  /** The base price is signed too, so checkout accepts another country at that same base price. */
  signsBase: boolean;
  unitMinor: bigint;
  exponent: number;
  currency: string;
  country: string;
  /** Exactly one of the two: a set for a company names its location instead of a Market. */
  marketId?: string;
  companyLocationId?: string;
  validThroughDay: number;
};
export function signedLine(line: CartJsLine): SignedLine | undefined {
  const carrier = line.properties?.[LINE];
  if (typeof carrier !== 'string' || !/^[A-Za-z0-9_-]{259,483}$/.test(carrier)) return;
  try {
    const bytes = Uint8Array.from(atob(carrier.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
    const count = bytes[60] ?? 0;
    const depth = bytes[61] ?? 0;
    const flags = bytes[5] ?? 255;
    if (ascii(0, 4) !== 'ISG3' || bytes[4] !== 3 || ![0, 1, 3].includes(flags) || count < 1 || count > 32 || depth > 5)
      return;
    if (bytes.length !== 194 + (flags ? 8 : 0) + 32 * depth || (bytes[177] ?? 255) >= count) return;
    const view = new DataView(bytes.buffer);
    return {
      prefix: carrier.slice(0, PREFIX_CHARS),
      signsBase: flags !== 0,
      unitMinor: view.getBigUint64(186),
      currency: ascii(62, 65),
      exponent: bytes[65] ?? 0,
      country: ascii(66, 68),
      [flags === 3 ? 'companyLocationId' : 'marketId']: view.getBigUint64(68).toString(),
      validThroughDay: view.getUint32(76),
    };
  } catch {
    return;
  }
}

export type CartReviewReason = 'changed' | 'context' | 'expired';
/**
 * Why designed lines no longer carry their signed prices, for presentation only. Native quantity changes and
 * removed lines are never a reason: each v3 line carries its own authorization and quantity is not signed.
 * - `context`: the cart currency differs from the signed one, or the storefront country/Market does while the set signs
 *   no base prices. Checkout refuses that at any price, and a free decoration's price looks right everywhere, so the
 *   price is not asked. A set with signed base prices keeps its prices in a country with the same base prices; when a
 *   price is lost in another country, the country is the likely cause;
 * - `expired`: the shared valid-through day may have passed. The day is shop-local and the browser cannot know
 *   the shop zone, so this only excludes sets that are certainly still valid (any zone is within one day of
 *   UTC). The server decides renewal;
 * - `changed`: anything else (an undecodable or legacy v2 line, mixed sets, a different observed unit price), and a set
 *   signed for another company location, or for a company while this customer buys for none, or the other way round.
 *   Checkout refuses that at any price, and renewal keeps the set's buyer, so it goes before `expired`.
 */
export function cartReviewReason(
  lines: CartJsLine[],
  context: { currency?: string; country?: string; marketId?: string; companyLocationId?: string },
  utcDay = Math.floor(Date.now() / 86400000),
): CartReviewReason | undefined {
  const signed = lines.map(signedLine);
  if (signed.some((line) => line && line.companyLocationId !== context.companyLocationId)) return 'changed';
  const prefix = signed[0]?.prefix;
  // Checkout accepts one signed set per cart, so lines from different sets need review too.
  const oneSet = signed.every((line) => line?.prefix === prefix);
  const market = context.marketId?.replace(/^gid:\/\/shopify\/Market\//, '');
  const elsewhere = signed.filter(
    (line) =>
      line &&
      ((!!context.country && line.country !== context.country) ||
        (!!market && !!line.marketId && line.marketId !== market)),
  );
  if (
    elsewhere.some((line) => !line?.signsBase) ||
    signed.some((line) => line && !!context.currency && line.currency !== context.currency)
  )
    return 'context';
  const day = oneSet ? signed[0]?.validThroughDay : undefined;
  // A free decoration keeps its price after its days are over in every time zone, and checkout still refuses it.
  const over = day !== undefined && day < utcDay - 1;
  if (oneSet && !over && !lines.some(customizedLineNeedsReview)) return;
  if (day !== undefined && day <= utcDay) return 'expired';
  return elsewhere.length ? 'context' : 'changed';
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
  const signed = signedLine(line);
  return !signed || !samePrice(line.original_price, signed);
}
