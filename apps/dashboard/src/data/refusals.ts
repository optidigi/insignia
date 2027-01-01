import type { ConfigRejectionCode } from '@insignia/contracts';

/** What stopped a store from publishing, in everyday words. */
const NAMES: { [code in ConfigRejectionCode]?: string } = {
  PUBLICATION_INCOMPLETE: 'Setup isn’t finished',
  DRAFT_INVALID: 'Setup isn’t finished',
  SETUP_CAPACITY_EXCEEDED: 'Setup is too large',
  PRICE_AMOUNT_INVALID: 'Wrong price',
  LEAN_PRICING_INVALID: 'Wrong price',
  PLAN_FEATURE_REQUIRED: 'Needs a higher plan',
  LOGO_LATER_PLAN_REQUIRED: 'Needs a higher plan',
  FREE_PRODUCT_TAKEN: 'Needs a higher plan',
  STORE_SETUP_PERMISSION_REQUIRED: 'Staff not allowed',
  GIFT_CARD_UNSUPPORTED: 'Gift card',
  SETUP_CURRENCY_UNSUPPORTED: 'Currency not supported',
  SHOP_CURRENCY_CHANGED: 'Currency changed',
  METHOD_LINKS_CHANGED: 'Method changed',
  METHOD_REVIEW_REQUIRED: 'Method changed',
  STORE_SETUP_INTERRUPTED: 'Publishing failed',
  PUBLICATION_UNAVAILABLE: 'Publishing failed',
  PUBLICATION_ANCHOR_CONFLICT: 'Publishing failed',
};
export const OTHER = 'Other';
export const refusalName = (code: string) => NAMES[code as ConfigRejectionCode] ?? OTHER;
