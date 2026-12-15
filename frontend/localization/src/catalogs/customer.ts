import type { SupportedLanguage } from '../core.js';
import type { TranslationCatalog } from '../internal/fixed-translator.js';
import de from './customer-de.js';
import en from './customer-en.js';
import es from './customer-es.js';
import fr from './customer-fr.js';
import it from './customer-it.js';
import nl from './customer-nl.js';

/** Every customer language at once (server, admin, Designer demo and library builds). */
export const customerCatalogs: Readonly<Record<SupportedLanguage, TranslationCatalog>> = { en, nl, de, fr, es, it };
