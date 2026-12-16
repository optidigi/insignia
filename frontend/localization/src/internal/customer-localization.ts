import {
  createLocaleController,
  createMessageFactory,
  type LocaleController,
  type LocaleControllerOptions,
  type LocaleInput,
  type LocaleResolutionOptions,
  type LocaleSnapshot,
  type LocaleUpdateResult,
  type MessageDescriptor,
  type ResolvedLocale,
  resolveLocale,
  type SupportedLanguage,
  type TypedTranslator,
} from '../core.js';
import {
  CUSTOMER_WORDING_MANIFEST,
  type CustomerWordingForm,
  type CustomerWordingManifestEntry,
  type CustomerWordingOverlay,
  customerDirectionForLocale,
  customerIntlSupports,
  customerWordingCatalog,
  customerWordingFormForCount,
  customerWordingSourceText,
  validateCustomerWordingOverlay,
} from '../customer-wording.js';
import type { CustomerMessageTable } from '../generated/catalog-types.js';
import { customerParameterContracts } from '../generated/customer-parameters.js';
import { createFixedTranslator, type TranslationCatalog, type TranslatorOptions } from './fixed-translator.js';

const namespaces = ['common', 'customer'] as const;
const customerWordingEntryByKey = new Map(CUSTOMER_WORDING_MANIFEST.map((entry) => [entry.key, entry]));

export type CustomerTranslator = TypedTranslator<CustomerMessageTable>;
export type CustomerMessageKey = keyof CustomerMessageTable & string;
export type CustomerTranslationParams<Key extends CustomerMessageKey> = CustomerMessageTable[Key];
export type CustomerMessage = MessageDescriptor<CustomerMessageTable>;
export type CustomerLocaleSnapshot = LocaleSnapshot<CustomerTranslator, CustomerMessage> &
  Readonly<{ wordingLocale: string | null }>;
export type CustomerLocaleController = Omit<LocaleController<CustomerTranslator, CustomerMessage>, 'getSnapshot'> & {
  getSnapshot(): CustomerLocaleSnapshot;
  setWordingOverlay(overlay: CustomerWordingOverlay | null, requestedLocale?: LocaleInput): Promise<LocaleUpdateResult>;
};
export type CustomerTranslatorOptions = TranslatorOptions & {
  /** Sparse merchant-authored customer copy for one exact canonical locale. */
  readonly wordingOverlay?: CustomerWordingOverlay | null;
};
export type CustomerControllerOptions = LocaleControllerOptions & CustomerTranslatorOptions;

export const customerMessage = createMessageFactory<CustomerMessageTable>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The customer translators over one set of catalogs. The bundled entry passes every language; the storefront's
 * entry passes English and loads another language when `prepareCustomerLocale` (or a controller) asks for it.
 * A translator for a language that is not loaded answers in English.
 */
export function createCustomerLocalization(
  catalogs: Readonly<Partial<Record<SupportedLanguage, TranslationCatalog>> & { en: TranslationCatalog }>,
  prepareCatalog?: (language: ResolvedLocale['activeLanguage']) => Promise<void>,
) {
  /** Returns a fresh, synchronous i18next instance for one modal or request. */
  function createCustomerTranslator(
    requestedLocale: LocaleInput = null,
    options: CustomerTranslatorOptions = {},
  ): CustomerLocaleSnapshot {
    const { wordingOverlay, ...translatorOptions } = options;
    const { activeLanguage } = resolveLocale(requestedLocale, translatorOptions);
    const locale = activeLanguage === 'en-XA' || catalogs[activeLanguage] ? requestedLocale : 'en';
    const validation = wordingOverlay ? validateCustomerWordingOverlay(wordingOverlay) : null;
    const canonicalRequestedLocale = resolveLocale(locale, translatorOptions).canonicalRequestedLocale;
    const activeOverlay =
      validation?.status === 'valid' && validation.overlay.locale === canonicalRequestedLocale
        ? validation.overlay
        : null;
    const localeResource = activeOverlay
      ? {
          locale: activeOverlay.locale,
          catalog: customerWordingCatalog(activeOverlay, customerWordingDefaultText) as TranslationCatalog,
        }
      : undefined;
    const fixed = createFixedTranslator<CustomerMessageTable>(
      catalogs,
      namespaces,
      customerParameterContracts,
      locale,
      translatorOptions,
      localeResource,
    );
    const wordingLocale = activeOverlay?.locale ?? null;
    const baselineFallback = activeOverlay
      ? createFixedTranslator<CustomerMessageTable>(
          catalogs,
          namespaces,
          customerParameterContracts,
          locale,
          translatorOptions,
        )
      : null;
    const fixedTranslate = fixed.t as unknown as (qualifiedKey: string, values?: unknown) => string;
    const baselineTranslate = baselineFallback?.t as unknown as
      | ((qualifiedKey: string, values?: unknown) => string)
      | undefined;
    const t = ((qualifiedKey: string, values?: unknown) => {
      if (activeOverlay && baselineTranslate && values !== null && typeof values === 'object') {
        const entry = customerWordingEntryByKey.get(qualifiedKey as CustomerMessageKey);
        const count = (values as Readonly<Record<string, unknown>>).count;
        if (entry?.kind === 'plural' && typeof count === 'number') {
          const form = customerWordingFormForCount(entry, activeOverlay.locale, count);
          if (form !== null && activeOverlay.messages[entry.key]?.[form] === undefined) {
            return baselineTranslate(qualifiedKey, values);
          }
        }
      }
      return fixedTranslate(qualifiedKey, values);
    }) as CustomerTranslator;
    return Object.freeze({
      ...fixed,
      t,
      ...(activeOverlay
        ? {
            formatLocale: customerIntlSupports(activeOverlay.locale) ? activeOverlay.locale : 'en',
            lang: activeOverlay.locale,
            dir: customerDirectionForLocale(activeOverlay.locale),
          }
        : {}),
      wordingLocale,
      message: (descriptor: CustomerMessage) => {
        const dynamicTranslator = t as unknown as (key: string, values?: unknown) => string;
        return dynamicTranslator(descriptor.key, descriptor.args[0]);
      },
    });
  }

  /** Creates an isolated controller for one mounted customer session; a language change loads it first. */
  function createCustomerLocaleController(
    initialLocale: LocaleInput = null,
    options: CustomerControllerOptions = {},
  ): CustomerLocaleController {
    let wordingOverlay = options.wordingOverlay ?? null;
    const controller = createLocaleController(
      initialLocale,
      (requestedLocale) => createCustomerTranslator(requestedLocale, { ...options, wordingOverlay }),
      {
        ...options,
        async prepareLocale(resolved) {
          await Promise.all([prepareCatalog?.(resolved.activeLanguage), options.prepareLocale?.(resolved)]);
        },
      },
    );
    return {
      getSnapshot: () => controller.getSnapshot() as CustomerLocaleSnapshot,
      subscribe: (listener) => controller.subscribe(listener),
      setLocale: (requestedLocale) => controller.setLocale(requestedLocale),
      async setWordingOverlay(nextOverlay, requestedLocale = controller.getSnapshot().requestedLocale) {
        if (nextOverlay === null) {
          wordingOverlay = null;
        } else {
          const validation = validateCustomerWordingOverlay(nextOverlay);
          if (validation.status !== 'valid') return { status: 'failed' };
          wordingOverlay = validation.overlay;
        }
        return controller.setLocale(requestedLocale);
      },
    };
  }

  /** Loads the catalog a translator for `locale` needs; resolves at once when it is already there. */
  async function prepareCustomerLocale(locale: LocaleInput, options: LocaleResolutionOptions = {}): Promise<void> {
    await prepareCatalog?.(resolveLocale(locale, options).activeLanguage);
  }

  /** Uninterpolated built-in wording for one form; unsupported authoring locales use English. */
  function customerWordingDefaultText(
    entry: CustomerWordingManifestEntry,
    form: CustomerWordingForm,
    requestedLocale: string,
  ): string {
    const resolved = resolveLocale(requestedLocale);
    const language = resolved.activeLanguage === 'en-XA' ? 'en' : resolved.activeLanguage;
    const path = entry.key.slice(entry.key.indexOf(':') + 1).split('.');
    if (entry.kind === 'plural') path[path.length - 1] = `${path.at(-1)}_${form}`;
    let node: unknown = catalogs[language]?.[entry.namespace];
    for (const segment of path) node = isRecord(node) ? node[segment] : undefined;
    return typeof node === 'string' ? node : customerWordingSourceText(entry, form);
  }

  return {
    createCustomerTranslator,
    createCustomerLocaleController,
    prepareCustomerLocale,
    customerWordingDefaultText,
  };
}
