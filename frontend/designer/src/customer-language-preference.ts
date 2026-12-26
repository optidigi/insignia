import { parseLanguagePreference, type SupportedLanguage } from '@insignia/ui-localization/core';

const CUSTOMER_LANGUAGE_PREFERENCE_KEY = 'insignia.customer.language.v1';

export function readCustomerLanguagePreference(): SupportedLanguage | null {
  try {
    return parseLanguagePreference(window.localStorage.getItem(CUSTOMER_LANGUAGE_PREFERENCE_KEY));
  } catch {
    // Some storefront privacy settings block access to localStorage.
  }
  return null;
}

export function writeCustomerLanguagePreference(language: SupportedLanguage | null): void {
  try {
    if (language === null) {
      window.localStorage.removeItem(CUSTOMER_LANGUAGE_PREFERENCE_KEY);
    } else {
      window.localStorage.setItem(CUSTOMER_LANGUAGE_PREFERENCE_KEY, language);
    }
  } catch {
    // Component state still retains the selection for this mounted session.
  }
}
