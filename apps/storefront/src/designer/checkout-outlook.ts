import type { CartJsLine, cartReviewReason, signedLine } from '../cart-review.ts';
import type { CheckoutOutlook } from './repair-state.ts';

/** Passed in by the theme's startup code, which holds them already: importing them here would split that code. */
export type CartReview = { cartReviewReason: typeof cartReviewReason; signedLine: typeof signedLine };

/** What checkout does with these designed lines now. `accepted`: their prices are the signed ones, in whatever country the
 * cart is priced for, and the signed days last through today in every time zone. `refused`: another currency, or days that
 * are over in every time zone. Another shown price is `unknown`, because only checkout compares the exact one, and so is a
 * set without signed base prices, because this page may show an older country than the cart's. */
export function checkoutOutlook(
  review: CartReview,
  lines: CartJsLine[],
  context: { currency: string; companyLocationId?: string },
  utcDay = Math.floor(Date.now() / 86400000),
): CheckoutOutlook {
  const reason = review.cartReviewReason(lines, context, utcDay);
  const signed = lines.map(review.signedLine);
  if (reason === 'context' || signed.some((line) => line && line.validThroughDay < utcDay - 1)) return 'refused';
  const certain = signed.every((line) => line?.signsBase && line.validThroughDay > utcDay);
  return lines.length > 0 && !reason && certain ? 'accepted' : 'unknown';
}
