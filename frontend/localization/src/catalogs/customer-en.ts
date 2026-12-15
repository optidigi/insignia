import type { TranslationCatalog } from '../internal/fixed-translator.js';
import common from './en/common.json' with { type: 'json' };
import customer from './en/customer.json' with { type: 'json' };

export default { common, customer } satisfies TranslationCatalog;
