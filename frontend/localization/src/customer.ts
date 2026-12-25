import { customerCatalogs } from './catalogs/customer.js';
import { createCustomerLocalization } from './internal/customer-localization.js';

export * from './internal/customer-exports.js';

export const {
  createCustomerTranslator,
  createCustomerLocaleController,
  prepareCustomerLocale,
  customerWordingDefaultText,
} = createCustomerLocalization(customerCatalogs);
