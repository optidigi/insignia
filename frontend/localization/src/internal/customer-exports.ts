// Everything both customer entries export that does not depend on which catalogs are loaded.
export {
  CUSTOMER_WORDING_MANIFEST,
  type CustomerWordingForm,
  type CustomerWordingIssue,
  type CustomerWordingIssueCode,
  type CustomerWordingManifestEntry,
  type CustomerWordingOverlay,
  type CustomerWordingParameter,
  type CustomerWordingParameterType,
  type CustomerWordingPluralForm,
  type CustomerWordingValidation,
  customerDirectionForLocale,
  customerIntlSupports,
  customerWordingSourceText,
  requiredCustomerWordingForms,
  validateCustomerWordingOverlay,
} from '../customer-wording.js';
export {
  type CustomerControllerOptions,
  type CustomerLocaleController,
  type CustomerLocaleSnapshot,
  type CustomerMessage,
  type CustomerMessageKey,
  type CustomerTranslationParams,
  type CustomerTranslator,
  type CustomerTranslatorOptions,
  customerMessage,
} from './customer-localization.js';
