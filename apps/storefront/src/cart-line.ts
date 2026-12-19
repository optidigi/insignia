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
