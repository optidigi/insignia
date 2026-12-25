import type { QuoteProposal } from './buyer.ts';
import type { CartBucket } from './cart.ts';
import { LABEL, LINE, labelFits } from './cart-line.ts';

const clean = (text: string) => text.replace(/[\p{Cc}\s]+/gu, ' ').trim();

/** `heading: first, second`. Names that don't fit are counted (`and 2 more`), and one long name is cut. */
export function cartLabel(
  heading: string,
  placements: readonly string[],
  more = 'and [count] more',
): string | undefined {
  const names = placements.map(clean).filter(Boolean);
  const [first] = names;
  const key = clean(heading);
  if (!first || !key) return;
  const label = (shown: string, count: number) =>
    `${key}: ${shown}${names.length > count ? ` ${clean(more).replace('[count]', String(names.length - count))}` : ''}`;
  for (let count = names.length; count > 0; count--) {
    const whole = label(names.slice(0, count).join(', '), count);
    if (labelFits(whole)) return whole;
  }
  // By visible character, so that a joined emoji isn't cut in half; an old browser cuts by code point.
  const letters =
    typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter().segment(first), ({ segment }) => segment)
      : [...first];
  while (letters.length > 1) {
    letters.pop();
    const cut = label(`${letters.join('').trimEnd()}…`, 1);
    if (labelFits(cut)) return cut;
  }
  return;
}

/** A design's placements as the shopper sees them, in the product's order. One that no longer exists has no name. */
export function placementNames(
  design: { placements: readonly { placementId: string }[] },
  placements: readonly { id: string; label: string }[],
): string[] {
  const chosen = new Set(design.placements.map(({ placementId }) => placementId));
  return placements.flatMap(({ id, label }) => (chosen.has(id) && clean(label)) || []);
}

/** A cart line's label that is worth writing again; the shopper may have put anything there. */
export const keptLabel = (value: unknown): string | undefined =>
  typeof value === 'string' && value && labelFits(value) ? value : undefined;

export const withLabel = <T extends Record<string, unknown>>(properties: T, label: string | undefined) =>
  label ? { ...properties, [LABEL]: label } : properties;

/**
 * Labels an accepted set's lines. The lines follow the proposal's groups and their variants, and pricing splits a
 * variant into two lines when a setup fee doesn't divide evenly over its pieces. So each variant takes the next lines
 * until their quantities add up to its own. A set that doesn't add up exactly stays unlabelled as a whole rather than
 * naming another design's placements.
 */
export function labelledBuckets(
  buckets: readonly CartBucket[],
  proposal: QuoteProposal | undefined,
  /** Each product's placements in the order the shopper sees them. */
  placements: ReadonlyMap<string, readonly { id: string; label: string }[]>,
  heading: string,
  more?: string,
): CartBucket[] {
  const result: CartBucket[] = [];
  for (const { selection } of proposal?.groups ?? []) {
    if (!selection) return [...buckets];
    const label = cartLabel(heading, placementNames(selection.design, placements.get(selection.productId) ?? []), more);
    for (const { variantId, quantity } of selection.variants)
      for (let left = quantity; left > 0; ) {
        const bucket = buckets[result.length];
        if (!bucket || bucket.variantId !== variantId || bucket.quantity > left) return [...buckets];
        left -= bucket.quantity;
        result.push(bucket.properties[LINE] ? { ...bucket, properties: withLabel(bucket.properties, label) } : bucket);
      }
  }
  return result.length === buckets.length ? result : [...buckets];
}
