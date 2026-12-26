import { customerCatalogs, prepareCustomerCatalog } from './catalogs/customer-browser.js';
import { createCustomerLocalization } from './internal/customer-localization.js';

export * from './internal/customer-exports.js';

/** Export condition `insignia-lazy-customer-locales`. Await `prepareCustomerLocale` before creating a translator for
 * a buyer's language. */
export const {
  createCustomerTranslator,
  createCustomerLocaleController,
  prepareCustomerLocale,
  customerWordingDefaultText,
} = createCustomerLocalization(customerCatalogs, prepareCustomerCatalog);
