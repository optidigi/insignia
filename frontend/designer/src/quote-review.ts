import { formatMoney } from '@insignia/ui-localization/money';

export type DesignerQuoteReview = {
  intentId?: string;
  expiresAt?: string;
  currency: string;
  exponent: number;
  totalMinor?: string;
  customizedQuantity: number;
  /** Host navigation identity only; never purchase authority. */
  currentGroupId?: string;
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
export function reviewMoney(
  review: Pick<DesignerQuoteReview, 'currency' | 'exponent'>,
  minor: string,
  locale: string,
): string {
  return formatMoney(minor, { currency: review.currency, exponent: review.exponent, locale });
}

/** An identical design in the cart shares one group and amount: then this is the whole review. */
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

/** The amount always comes from the server: any difference, even one cent, shows no price. */
export function pricedQuantity(review: DesignerQuoteReview | undefined, quantity: number, printMinors: number[]) {
  const customization = quoteReviewBreakdown(review)?.customization;
  return review?.customizedQuantity === quantity &&
    customization === String(BigInt(quantity) * BigInt(printMinors.reduce((sum, minor) => sum + minor, 0)))
    ? quantity
    : undefined;
}
