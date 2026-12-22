import type { CartJsLine, cartReviewReason, signedLine } from '../cart-review.ts';

/** Passed in by the theme's startup code, which holds them already: importing them here would split that code. */
export type CartReview = { cartReviewReason: typeof cartReviewReason; signedLine: typeof signedLine };

/** Whether checkout surely accepts these designed lines now: their prices are the signed ones for this context, and the
 * signed days last through today in every time zone. */
export function certainlyCheckoutReady(
  review: CartReview,
  lines: CartJsLine[],
  context: Parameters<typeof cartReviewReason>[1],
  utcDay = Math.floor(Date.now() / 86400000),
): boolean {
  return (
    lines.length > 0 &&
    review.cartReviewReason(lines, context, utcDay) === undefined &&
    lines.every((line) => (review.signedLine(line)?.validThroughDay ?? 0) > utcDay)
  );
}
