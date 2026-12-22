import type { QuoteProposal } from './buyer.ts';
import type { CartBucket } from './cart.ts';
import { LINE } from './cart-line.ts';

/**
 * A readable line beside the signed carrier, such as `Customized: Front, Left chest`. Cart Transform shows it in checkout
 * and on Shopify's order pages (CART-LINE-V3.md, readable label). It is never proof: anyone can change it, so nothing
 * may decide by it. The name deliberately doesn't start with `_insignia_`: order reading takes every such property for
 * a signed line, and `_` keeps it out of the theme's cart.
 */
export const LABEL = '_customized_label';
/** `MAX_LABEL_JSON_BYTES` in crates/cart-authorization/src/capacity.rs: Transform leaves a longer label out. */
const MAX_JSON_BYTES = 120;

const fits = (label: string) => new TextEncoder().encode(JSON.stringify(label)).byteLength - 2 <= MAX_JSON_BYTES;
const clean = (text: string) => text.replace(/[\p{Cc}\s]+/gu, ' ').trim();

/** `heading: first, second`. Names that don't fit are counted (`+2`), and one long name is cut. */
export function cartLabel(heading: string, placements: readonly string[]): string | undefined {
  const names = placements.map(clean).filter(Boolean);
  const [first] = names;
  const key = clean(heading);
  if (!first || !key) return;
  const label = (shown: string, count: number) =>
    `${key}: ${shown}${names.length > count ? ` +${names.length - count}` : ''}`;
  for (let count = names.length; count > 0; count--) {
    const whole = label(names.slice(0, count).join(', '), count);
    if (fits(whole)) return whole;
  }
  for (const letters = [...first]; letters.length > 1; ) {
    letters.pop();
    const cut = label(`${letters.join('').trimEnd()}…`, 1);
    if (fits(cut)) return cut;
  }
  return;
}

/** A cart line's label that is worth writing again; the shopper may have put anything there. */
export const keptLabel = (value: unknown): string | undefined =>
  typeof value === 'string' && value && fits(value) ? value : undefined;

export const withLabel = <T extends Record<string, unknown>>(properties: T, label: string | undefined) =>
  label ? { ...properties, [LABEL]: label } : properties;

/**
 * Labels an accepted set's lines. The set has one line per design and variant, in the order of the proposal's groups;
 * an answer that doesn't match line by line stays unlabelled rather than naming another design's placements.
 */
export function labelledBuckets(
  buckets: readonly CartBucket[],
  proposal: QuoteProposal | undefined,
  /** Each product's placements in the order the shopper sees them. */
  placements: ReadonlyMap<string, readonly { id: string; label: string }[]>,
  heading: string,
): CartBucket[] {
  const lines = (proposal?.groups ?? []).flatMap(({ selection }) =>
    (selection?.variants ?? []).map(({ variantId }) => ({ variantId, selection })),
  );
  const matches =
    lines.length === buckets.length && buckets.every((bucket, index) => bucket.variantId === lines[index]?.variantId);
  return buckets.map((bucket, index) => {
    const selection = matches ? lines[index]?.selection : undefined;
    if (!selection || !bucket.properties[LINE]) return bucket;
    const chosen = new Set(selection.design.placements.map(({ placementId }) => placementId));
    const names = (placements.get(selection.productId) ?? []).filter(({ id }) => chosen.has(id));
    return {
      ...bucket,
      properties: withLabel(
        bucket.properties,
        cartLabel(
          heading,
          names.map(({ label }) => label),
        ),
      ),
    };
  });
}
