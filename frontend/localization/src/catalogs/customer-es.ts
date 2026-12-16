import type { TranslationCatalog } from '../internal/fixed-translator.js';
import common from './es/common.json' with { type: 'json' };
import customer from './es/customer.json' with { type: 'json' };

export default { common, customer } satisfies TranslationCatalog;
