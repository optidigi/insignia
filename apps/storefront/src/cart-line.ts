/** The cart-line properties Insignia writes. The page entry loads this module with every page: keep it small. */

/** The per-line v3 authorization property (layout owner: packages/cart-authorization/src/line-v3.ts). */
export const LINE = '_insignia_line_v3';
/** Historical v2 carriers. Never written any more; an apply replaces leftover lines and clears the
 * cart attribute. */
export const LEGACY_QUOTE = '_insignia_quote_v2';
const LEGACY_MEMBER = '_insignia_member_v2';
/** Shared signed header + signature: the first 236 characters of every line carrier of one set. */
export const PREFIX_CHARS = 236;
/** A line Insignia wrote, whether or not its content is still valid. */
export const isCustomized = (line: { properties?: Record<string, unknown> }) =>
  !!line.properties && [LINE, LEGACY_QUOTE, LEGACY_MEMBER].some((key) => Object.hasOwn(line.properties ?? {}, key));

/**
 * A readable line beside the signed carrier, such as `Customized: Front, Left chest`. The cart shows it on the line, and
 * Cart Transform in checkout and on Shopify's order pages (CART-LINE-V3.md, readable label). It is never proof: anyone
 * can change it, so nothing may decide by it. The name deliberately doesn't start with `_insignia_`: order reading takes
 * every such property for a signed line, and `_` keeps themes from listing it themselves.
 */
export const LABEL = '_customized_label';
/** `MAX_LABEL_JSON_BYTES` in crates/cart-authorization/src/capacity.rs: Transform leaves a longer label out. */
const MAX_JSON_BYTES = 120;
export const labelFits = (label: string) =>
  new TextEncoder().encode(JSON.stringify(label)).byteLength - 2 <= MAX_JSON_BYTES;
/** A line's label when checkout would show it too (`readable_label` in crates/cart-transform/src/main.rs). */
export function shownLabel(line: { properties?: Record<string, unknown> }): string | undefined {
  const label = line.properties?.[LABEL];
  return typeof label === 'string' &&
    !/\p{Cc}/u.test(label) &&
    /^(?!\s*_)(?!\s*: ).+?: \s*\S/u.test(label) &&
    labelFits(label)
    ? label
    : undefined;
}
