import { formatMoney } from '@insignia/ui-localization/money';

export type DesignerQuoteReview = {
  intentId?: string;
  expiresAt?: string;
  currency: string;
  exponent: number;
  totalMinor?: string;
  customizedQuantity: number;
  /** Items that leave the cart with this change, though they could still be ordered. */
  leavingQuantity?: number;
  /** The product's title, when exactly one item leaves and its name is known. */
  leavingName?: string;
  /** Host navigation identity only; never purchase authority. */
  currentGroupId?: string;
  /** What a removal takes out of the cart, named like `groups`. */
  removed?: { label?: string; detail?: string; quantity: number }[];
  /**
   * `label` is the product's title; without one the Designer words a fallback in its current language (#424).
   * `detail` names the garments of a design of the current product, so same-product designs differ (#503).
   */
  groups: {
    id: string;
    label?: string;
    detail?: string;
    quantity: number;
    totalMinor?: string;
    baseTotalMinor?: string;
    editable?: boolean;
  }[];
};
/** One of the review's server amounts as text. */
export function reviewMoney(
  review: Pick<DesignerQuoteReview, 'currency' | 'exponent'>,
  minor: string,
  locale: string,
): string {
  return formatMoney(minor, { currency: review.currency, exponent: review.exponent, locale });
}

/**
 * The review's own amounts for the open design alone. The whole review when it has no group for just these items: an
 * identical design already in the cart shares one group with them, and the quote gives that group one amount.
 */
export function openDesignReview(review: DesignerQuoteReview, quantity: number): DesignerQuoteReview {
  const design = review.groups.find((group) => group.id === review.currentGroupId && group.quantity === quantity);
  if (!design) return review;
  const { totalMinor: _whole, ...rest } = review;
  return {
    ...rest,
    ...(design.totalMinor !== undefined ? { totalMinor: design.totalMinor } : {}),
    customizedQuantity: design.quantity,
    groups: [design],
  };
}

export function quoteReviewBreakdown(review: DesignerQuoteReview | undefined) {
  if (review?.totalMinor === undefined || review.groups.length === 0) return undefined;
  let base = 0n;
  for (const { baseTotalMinor } of review.groups) {
    if (baseTotalMinor === undefined || !/^(?:0|[1-9][0-9]{0,19})$/.test(baseTotalMinor)) return undefined;
    base += BigInt(baseTotalMinor);
  }
  return { base: base.toString(), customization: (BigInt(review.totalMinor) - base).toString() };
}

/**
 * The items to price each print for, when the prints' own prices make up exactly the customization amount. The amount
 * always comes from the server: any difference, also of one cent, means no print shows a price.
 */
export function pricedQuantity(review: DesignerQuoteReview | undefined, quantity: number, printMinors: number[]) {
  const customization = quoteReviewBreakdown(review)?.customization;
  return review?.customizedQuantity === quantity &&
    customization === String(quantity * printMinors.reduce((sum, minor) => sum + minor, 0))
    ? quantity
    : undefined;
}
