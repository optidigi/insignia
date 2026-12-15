import type { ResolvedLocale, SupportedLanguage } from '../core.js';
import type { TranslationCatalog } from '../internal/fixed-translator.js';
import english from './customer-en.js';

// One chunk per language: a buyer fetches English (the source and fallback) and their own language only.
const loadCatalog = {
  de: () => import('./customer-de.js'),
  es: () => import('./customer-es.js'),
  fr: () => import('./customer-fr.js'),
  it: () => import('./customer-it.js'),
  nl: () => import('./customer-nl.js'),
};

const loaded: Partial<Record<SupportedLanguage, TranslationCatalog>> & { en: TranslationCatalog } = { en: english };
export const customerCatalogs: Readonly<typeof loaded> = loaded;

export async function prepareCustomerCatalog(language: ResolvedLocale['activeLanguage']): Promise<void> {
  if (language === 'en' || language === 'en-XA' || loaded[language]) return;
  loaded[language] = (await loadCatalog[language]()).default;
}
