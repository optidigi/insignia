import { customerCatalogs } from './catalogs/customer.js';
import { createCustomerLocalization } from './internal/customer-localization.js';

export * from './internal/customer-exports.js';

/** Every customer language is bundled: `prepareCustomerLocale` resolves at once. */
export const {
  createCustomerTranslator,
  createCustomerLocaleController,
  prepareCustomerLocale,
  customerWordingDefaultText,
} = createCustomerLocalization(customerCatalogs);
