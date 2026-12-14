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
  'PRODUCTION_DIMENSIONS_REQUIRED',
  'METHOD_REVIEW_REQUIRED',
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
  'PUBLICATION_ANCHOR_CONFLICT',
  'INSTALLATION_CHANGED',
] as const;
export type ConfigRejectionCode = (typeof CONFIG_REJECTION_CODES)[number];

/**
 * The `code` of a 403 from the product configuration route when the session can still read but lacks edit
 * permission. The route answers it before any effect of that request, so the request may be retried once permission
 * returns. It means only that edit permission is missing; it does not prove the setup authority is still current,
 * which is why the client re-verifies authority after it. Every other 403 or 401 there means the session,
 * installation or setup authority is gone.
 */
export const EDIT_PERMISSION_REQUIRED = 'EDIT_PERMISSION_REQUIRED';
