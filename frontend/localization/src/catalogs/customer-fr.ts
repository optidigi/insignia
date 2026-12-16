import type { TranslationCatalog } from '../internal/fixed-translator.js';
import common from './fr/common.json' with { type: 'json' };
import customer from './fr/customer.json' with { type: 'json' };

export default { common, customer } satisfies TranslationCatalog;
