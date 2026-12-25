/**
 * Stable reason codes carried as `code` on every 422 from the product configuration route
 * (`/api/admin/products/:id/config`). A 422 is a rejection, never a lost request: retrying
 * the same request returns the same code. Messages may change; these codes do not.
 */
export const CONFIG_REJECTION_CODES = [
  // Request shape (the admin client sent a malformed command).
  'IDEMPOTENCY_KEY_REQUIRED',
  'INVALID_COMMAND',
  'INVALID_RECONCILIATION_IDENTITY',
  'MEDIA_URL_NOT_CANONICAL',
  // Draft content (save and publish validate the same draft rules).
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
  // Current state changed or does not allow the command.
  'REQUIRED_MODE_REQUIRED',
  'SHOP_CURRENCY_CHANGED',
  'METHOD_LINKS_CHANGED',
  // Publication readiness.
  'PUBLICATION_INCOMPLETE',
  'METHOD_REVIEW_REQUIRED',
  // Shopify's cart transform does not support gift cards; refused at setup and at publish.
  'GIFT_CARD_UNSUPPORTED',
  // Publication refused for the store as a whole; nothing was published. A 403 means only lost access.
  'PLAN_FEATURE_REQUIRED',
  // The only feature missing is collecting artwork after checkout; turning it off also allows publishing.
  'LOGO_LATER_PLAN_REQUIRED',
  // Free's one live customizable product is held by another product; choosing this one for Free, or upgrading, allows it.
  'FREE_PRODUCT_TAKEN',
  'PUBLICATION_UNAVAILABLE',
  // A new store's checkout Functions are not blocking yet (spec §6.2); nothing was published, publish again later.
  'STORE_PREPARING',
  // Setting up a new store's checkout Functions stopped part-way; nothing was published, publishing again resumes it.
  'STORE_SETUP_INTERRUPTED',
  // The store's checkout Functions aren't as Insignia needs them, and only the merchant can change that in Shopify.
  'STORE_FUNCTIONS_UNAVAILABLE',
  'PUBLICATION_ANCHOR_CONFLICT',
  'INSTALLATION_CHANGED',
] as const;
export type ConfigRejectionCode = (typeof CONFIG_REJECTION_CODES)[number];

/**
 * Why the editor read says a product cannot be published right now (`publishEligibility.refusalCode`), reusing the rejection
 * codes a publish refused for the same reason answers with, so the admin says it in the merchant's language. The
 * English `reason` stays for logs and API clients; the admin never shows it.
 */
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

/**
 * Why a publish was refused with PUBLICATION_INCOMPLETE, one per validation issue (`validationIssues[].code`),
 * so the admin can say it in the merchant's language. The issue's English `message` stays for logs and API clients.
 */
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
/** One PUBLICATION_INCOMPLETE validation issue. `groupName` and `viewName` are the merchant's own names it mentions. */
export type PublicationProblem = {
  code: PublicationProblemCode;
  message: string;
  groupName?: string;
  viewName?: string;
};

/**
 * The `code` of a 403 from the product configuration route when the session can still read but lacks edit
 * permission. The route answers it before any effect of that request, so the request may be retried once permission
 * returns. It means only that edit permission is missing; it does not prove the setup authority is still current,
 * which is why the client re-verifies authority after it. Every other 403 or 401 there means the session,
 * installation or setup authority is gone.
 */
export const EDIT_PERMISSION_REQUIRED = 'EDIT_PERMISSION_REQUIRED';

/** The `code` of a 409 from removing a setup: its saved draft is another version than the page showed. Nothing changed. */
export const SETUP_CHANGED = 'SETUP_CHANGED';
