import type { ConfigRejectionCode } from '@insignia/contracts';

export { CONFIG_REJECTION_CODES, type ConfigRejectionCode } from '@insignia/contracts';

/** The admin translates the code; the English `reason` is only for logs and API clients. */
export const PUBLISH_ELIGIBILITY_CODES = [
  'PLAN_FEATURE_REQUIRED',
  'LOGO_LATER_PLAN_REQUIRED',
  'FREE_PRODUCT_TAKEN',
  'PUBLICATION_UNAVAILABLE',
  'REQUIRED_MODE_REQUIRED',
  'SHOP_CURRENCY_CHANGED',
  'LEAN_PRICING_INVALID',
  'GIFT_CARD_UNSUPPORTED',
] as const satisfies readonly ConfigRejectionCode[];
export type PublishEligibilityCode = (typeof PUBLISH_ELIGIBILITY_CODES)[number];

export const PUBLICATION_PROBLEM_CODES = [
  'product-identity-changed',
  'variants-unavailable',
  'variants-changed',
  'media-not-owned',
  'media-changed',
  'upload-unavailable',
  'required-mode',
  'capacity-exceeded',
  'view-required',
  'placement-required',
  'variant-image-required',
  'variant-alignment-review',
  'method-review-required',
  'image-required',
  'image-dimensions-changed',
  'alignment-review',
  'placement-incomplete',
  'price-required',
  'movement-area-required',
  'setup-incomplete',
] as const;
export type PublicationProblemCode = (typeof PUBLICATION_PROBLEM_CODES)[number];
export type PublicationProblem = {
  code: PublicationProblemCode;
  message: string;
  groupName?: string;
  viewName?: string;
};

/**
 * Answered before any effect, so the request may be retried once permission returns; any other
 * 401/403 means authority is gone.
 */
export const EDIT_PERMISSION_REQUIRED = 'EDIT_PERMISSION_REQUIRED';

/** Only for an account without product rights; every other 403 is about the session, store or installation. */
export const READ_PERMISSION_REQUIRED = 'READ_PERMISSION_REQUIRED';
/** The same for order rights. */
export const ORDERS_PERMISSION_REQUIRED = 'ORDERS_PERMISSION_REQUIRED';

export const SETUP_CHANGED = 'SETUP_CHANGED';
