import type { TranslationCatalog } from '../internal/fixed-translator.js';
import common from './it/common.json' with { type: 'json' };
import customer from './it/customer.json' with { type: 'json' };

export default { common, customer } satisfies TranslationCatalog;
