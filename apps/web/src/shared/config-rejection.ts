/** A 422 is a rejection, never a lost request. Messages may change; these codes do not. */
export const CONFIG_REJECTION_CODES = [
  'IDEMPOTENCY_KEY_REQUIRED',
  'INVALID_COMMAND',
  'INVALID_RECONCILIATION_IDENTITY',
  'MEDIA_URL_NOT_CANONICAL',
  'DRAFT_SCHEMA_INVALID',
  'PRODUCT_IDENTITY_CHANGED',
  'SETUP_CAPACITY_EXCEEDED',
  'SETUP_MEDIA_NOT_OWNED',
  'SETUP_IDENTITY_INVALID',
  'SETUP_SIZE_INVALID',
  'SETUP_METHOD_UNKNOWN',
  'SETUP_CURRENCY_UNSUPPORTED',
  'PRICE_AMOUNT_INVALID',
  'LEAN_PRICING_INVALID',
  'GEOMETRY_INVALID',
  'CONFIG_POLICY_INVALID',
  'LABEL_REFERENCE_INVALID',
  'DRAFT_INVALID',
  'REQUIRED_MODE_REQUIRED',
  'SHOP_CURRENCY_CHANGED',
  'METHOD_LINKS_CHANGED',
  'PUBLICATION_INCOMPLETE',
  'METHOD_REVIEW_REQUIRED',
  'GIFT_CARD_UNSUPPORTED',
  'PLAN_FEATURE_REQUIRED',
  'LOGO_LATER_PLAN_REQUIRED',
  'FREE_PRODUCT_TAKEN',
  'PUBLICATION_UNAVAILABLE',
  'STORE_PREPARING',
  'STORE_SETUP_INTERRUPTED',
  'PUBLICATION_ANCHOR_CONFLICT',
  'INSTALLATION_CHANGED',
] as const;
export type ConfigRejectionCode = (typeof CONFIG_REJECTION_CODES)[number];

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

export const SETUP_CHANGED = 'SETUP_CHANGED';
