import type { CartJsLine, cartReviewReason, signedLine } from '../cart-review.ts';
import type { CheckoutOutlook } from './repair-state.ts';

/** Passed in by the theme's startup code, which holds them already: importing them here would split that code. */
export type CartReview = { cartReviewReason: typeof cartReviewReason; signedLine: typeof signedLine };

/** What checkout does with these designed lines now. `accepted`: their prices are the signed ones for this context, and the
 * signed days last through today in every time zone. `refused`: another context, or days that are over in every time zone.
 * Another shown price is `unknown`, because only checkout compares the exact one. */
export function checkoutOutlook(
  review: CartReview,
  lines: CartJsLine[],
  context: Parameters<typeof cartReviewReason>[1],
  utcDay = Math.floor(Date.now() / 86400000),
): CheckoutOutlook {
  const reason = review.cartReviewReason(lines, context, utcDay);
  const days = lines.map((line) => review.signedLine(line)?.validThroughDay);
  if (reason === 'context' || days.some((day) => day !== undefined && day < utcDay - 1)) return 'refused';
  return lines.length > 0 && !reason && days.every((day) => (day ?? 0) > utcDay) ? 'accepted' : 'unknown';
}
