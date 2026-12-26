/** The page entry loads this module with every page: keep it small. */

export const LINE = '_insignia_line_v3';
/** Signed header and signature, shared by every line carrier of one set. */
export const PREFIX_CHARS = 236;
export const isCustomized = (line: { properties?: Record<string, unknown> }) =>
  !!line.properties && Object.hasOwn(line.properties, LINE);

/**
 * Never proof: anyone can change it, so nothing may decide by it. It deliberately lacks the
 * `_insignia_` prefix, which order reading takes for a signed line.
 */
export const LABEL = '_customized_label';
/**
 * Mirrors `MAX_LABEL_JSON_BYTES` in crates/cart-authorization/src/capacity.rs: Transform leaves a
 * longer label out.
 */
const MAX_JSON_BYTES = 120;
export const labelFits = (label: string) =>
  new TextEncoder().encode(JSON.stringify(label)).byteLength - 2 <= MAX_JSON_BYTES;
/** Mirrors `readable_label` in crates/cart-transform/src/main.rs. */
export function shownLabel(line: { properties?: Record<string, unknown> }): string | undefined {
  const label = line.properties?.[LABEL];
  return typeof label === 'string' &&
    !/\p{Cc}/u.test(label) &&
    /^(?!\s*_)(?!\s*: ).+?: \s*\S/u.test(label) &&
    labelFits(label)
    ? label
    : undefined;
}
