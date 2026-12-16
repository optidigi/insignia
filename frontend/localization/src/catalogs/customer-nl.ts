import type { TranslationCatalog } from '../internal/fixed-translator.js';
import common from './nl/common.json' with { type: 'json' };
import customer from './nl/customer.json' with { type: 'json' };

export default { common, customer } satisfies TranslationCatalog;
