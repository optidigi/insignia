import type { TranslationCatalog } from '../internal/fixed-translator.js';
import common from './de/common.json' with { type: 'json' };
import customer from './de/customer.json' with { type: 'json' };

export default { common, customer } satisfies TranslationCatalog;
