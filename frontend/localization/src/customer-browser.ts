import { customerCatalogs, prepareCustomerCatalog } from './catalogs/customer-browser.js';
import { createCustomerLocalization } from './internal/customer-localization.js';

export * from './internal/customer-exports.js';

/**
 * The storefront's customer entry (export condition `insignia-lazy-customer-locales`): English is bundled, and each
 * other language is its own chunk. Await `prepareCustomerLocale` before creating a translator for a buyer's
 * language; a controller loads a language it switches to itself.
 */
export const {
  createCustomerTranslator,
  createCustomerLocaleController,
  prepareCustomerLocale,
  customerWordingDefaultText,
} = createCustomerLocalization(customerCatalogs, prepareCustomerCatalog);
