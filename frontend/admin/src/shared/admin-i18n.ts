import {
  type AdminLocaleController,
  type AdminLocaleSnapshot,
  createAdminLocaleController,
  createAdminTranslator,
} from '@insignia/ui-localization/admin';
import { parseLanguagePreference, type SupportedLanguage } from '@insignia/ui-localization/core';
import { createPreactLocaleBindings } from '@insignia/ui-localization/preact';
import { type ComponentType, h } from 'preact';
import { useRef } from 'preact/hooks';
import { withEmbeddedContext } from './embedded-context.ts';

const controllerSlot: unique symbol = Symbol.for('insignia.admin.locale.controller.v1');
const installedSlot: unique symbol = Symbol.for('insignia.admin.locale.installed.v1');
const hostLocaleSlot: unique symbol = Symbol.for('insignia.admin.locale.host.v1');
const choiceSlot: unique symbol = Symbol.for('insignia.admin.locale.choice.v1');
const preferenceSlot: unique symbol = Symbol.for('insignia.admin.locale.preference.v1');
const preferenceStorageSlot: unique symbol = Symbol.for('insignia.admin.locale.preference-storage.v1');
export const ADMIN_LANGUAGE_PREFERENCE_KEY = 'insignia.admin.language.v1';
type PreferenceStorage = 'durable' | 'session';
type LocalizedDocument = Document & {
  [controllerSlot]?: AdminLocaleController;
  [installedSlot]?: boolean;
  [hostLocaleSlot]?: string | null;
  [choiceSlot]?: ReturnType<AdminLocaleController['setLocale']>;
  [preferenceSlot]?: SupportedLanguage | null;
  [preferenceStorageSlot]?: PreferenceStorage;
};

const bindings = createPreactLocaleBindings(() => createAdminTranslator());
export const AdminLocaleProvider = bindings.LocaleProvider;
export const useAdminLocale = bindings.useLocale;

function previewExpansion(document: Document): boolean {
  const url = new URL(document.URL);
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.searchParams.get('__i18n') === 'expanded';
}

type AppBridge = { config?: { locale?: unknown }; user?: () => Promise<{ locale?: unknown }> };
const appBridge = (document: Document) => (document.defaultView as unknown as { shopify?: AppBridge } | null)?.shopify;

/** The staff member's regional format refines the host language, e.g. `en` to `en-NL`; it never changes it. */
function withRegionalFormat(hostLocale: string | null, regional: unknown): string | null {
  if (typeof regional !== 'string' || regional.length > 128) return hostLocale;
  return !hostLocale || regional.split('-')[0] === hostLocale.split('-')[0] ? regional : hostLocale;
}

/**
 * App Bridge first copies the URL's `locale` to `config.locale` and later replaces it with the regional format, so
 * the URL decides the language and `config.locale` at most adds the region.
 */
function adminHostLocale(document: Document): string | null {
  if (previewExpansion(document)) return 'en-XA';
  const requested =
    document.documentElement.dataset.adminRequestedLocale || new URL(document.URL).searchParams.get('locale');
  try {
    return withRegionalFormat(requested, appBridge(document)?.config?.locale);
  } catch {
    // A host bootstrap failure must still allow a complete local fallback.
    return requested;
  }
}

/** The host's language stays the same in a document, even when Insignia uses another; its region can arrive later. */
export function originalAdminHostLocale(document: Document): string | null {
  const owner = document as LocalizedDocument;
  if (owner[hostLocaleSlot] === undefined) owner[hostLocaleSlot] = adminHostLocale(document);
  return owner[hostLocaleSlot] ?? null;
}

/** `user()` is App Bridge's own source for the regional format, so every load ends with the same formats. */
async function adoptRegionalFormat(document: Document, controller: AdminLocaleController): Promise<void> {
  try {
    const hostLocale = originalAdminHostLocale(document);
    const regional = withRegionalFormat(hostLocale, (await appBridge(document)?.user?.())?.locale);
    if (regional === hostLocale) return;
    const owner = document as LocalizedDocument;
    owner[hostLocaleSlot] = regional;
    // A language the merchant is choosing right now is stored once it has loaded; never cancel it.
    await owner[choiceSlot];
    if (readAdminLanguagePreference(document) === null) await controller.setLocale(regional);
  } catch {
    // Without an answer the page keeps the host language's own formats.
  }
}

/** A missing, inaccessible or malformed browser preference means automatic host language. */
export function readAdminLanguagePreference(document: Document): SupportedLanguage | null {
  const owner = document as LocalizedDocument;
  if (owner[preferenceSlot] !== undefined) return owner[preferenceSlot] ?? null;
  try {
    const preference = parseLanguagePreference(
      document.defaultView?.localStorage.getItem(ADMIN_LANGUAGE_PREFERENCE_KEY),
    );
    owner[preferenceSlot] = preference;
    owner[preferenceStorageSlot] = 'durable';
    return preference;
  } catch {
    owner[preferenceStorageSlot] = 'session';
    return null;
  }
}

/** Refresh durable choices on BFCache return while retaining session-only choices when writes were blocked. */
function refreshAdminLanguagePreference(document: Document): SupportedLanguage | null {
  const owner = document as LocalizedDocument;
  if (owner[preferenceStorageSlot] === 'session') return owner[preferenceSlot] ?? null;
  try {
    const preference = parseLanguagePreference(
      document.defaultView?.localStorage.getItem(ADMIN_LANGUAGE_PREFERENCE_KEY),
    );
    owner[preferenceSlot] = preference;
    owner[preferenceStorageSlot] = 'durable';
    return preference;
  } catch {
    owner[preferenceStorageSlot] = 'session';
    return owner[preferenceSlot] ?? null;
  }
}

/** Persistence is best-effort: a blocked browser store must not block this session's language change. */
export function writeAdminLanguagePreference(document: Document, value: SupportedLanguage | null): void {
  const owner = document as LocalizedDocument;
  owner[preferenceSlot] = value;
  try {
    const storage = document.defaultView?.localStorage;
    if (!storage) {
      owner[preferenceStorageSlot] = 'session';
      return;
    }
    if (value === null) storage.removeItem(ADMIN_LANGUAGE_PREFERENCE_KEY);
    else storage.setItem(ADMIN_LANGUAGE_PREFERENCE_KEY, value);
    owner[preferenceStorageSlot] = 'durable';
  } catch {
    owner[preferenceStorageSlot] = 'session';
    // Private browsing and embedded browser policies can disable local storage.
  }
}

/** Shows the merchant's choice; the caller stores it once it is activated. */
export function chooseAdminLanguage(document: Document, preference: SupportedLanguage | null) {
  const choice = getAdminLocaleController(document).setLocale(preference ?? originalAdminHostLocale(document));
  (document as LocalizedDocument)[choiceSlot] = choice;
  return choice;
}

/** One browser document, including separately bundled preview roots, owns one controller. */
export function getAdminLocaleController(document: Document): AdminLocaleController {
  const owner = document as LocalizedDocument;
  owner[controllerSlot] ??= createAdminLocaleController(originalAdminHostLocale(document), {
    allowPseudoLocale: previewExpansion(document),
  });
  return owner[controllerSlot];
}

/** Stable provider wrapper for each independently hydrated Astro island. */
export function withAdminLocale<Props extends object>(
  Component: ComponentType<Props>,
  options: { neutralWithoutLocale?: boolean } = {},
) {
  return function LocalizedAdminIsland(props: Props & { locale?: string | null }) {
    const retained = useRef<AdminLocaleController | undefined>(undefined);
    const initial = useRef<AdminLocaleSnapshot | undefined>(undefined);
    if (!initial.current) {
      const serverSnapshot = createAdminTranslator(props.locale);
      initial.current =
        options.neutralWithoutLocale && serverSnapshot.canonicalRequestedLocale === null
          ? { ...serverSnapshot, t: () => '', message: () => '' }
          : serverSnapshot;
    }
    retained.current ??=
      typeof document === 'undefined' ? createAdminLocaleController(props.locale) : getAdminLocaleController(document);
    return h(
      AdminLocaleProvider,
      { controller: retained.current, initialSnapshot: initial.current },
      h(Component, props),
    );
  };
}

/** Preserve only presentation context on app-owned navigation, never API/signature URLs. */
function adminLocaleHref(href: string, document: Document, requestedLocale: string | null): string {
  try {
    const url = new URL(href, document.URL);
    if (url.origin !== new URL(document.URL).origin || !url.pathname.startsWith('/admin/')) return href;
    if (requestedLocale) url.searchParams.set('locale', requestedLocale);
    return withEmbeddedContext(`${url.pathname}${url.search}${url.hash}`, document.URL);
  } catch {
    return href;
  }
}

export function installAdminLocalization(document: Document): void {
  const owner = document as LocalizedDocument;
  if (owner[installedSlot]) return;
  owner[installedSlot] = true;
  const controller = getAdminLocaleController(document);
  const syncMetadata = () => {
    const snapshot = controller.getSnapshot();
    document.documentElement.lang = snapshot.lang;
    document.documentElement.dir = snapshot.dir;
    document.documentElement.dataset.adminFormatLocale = snapshot.formatLocale;
    const titles = [
      'home',
      'products',
      'orders',
      'order',
      'methods',
      'configuration',
      'settings',
      'billing',
      'permissions',
      'privacy',
      'storefront',
      'unavailable',
    ] as const;
    const titleKey = titles
      .map((name) => `admin-shell:titles.${name}` as const)
      .find((key) => key === document.documentElement.dataset.adminTitleKey);
    if (titleKey) document.title = snapshot.t('admin-shell:pageTitle', { title: snapshot.t(titleKey) });
    const navigationTemplate = document.querySelector<HTMLTemplateElement>('[data-admin-nav-template]');
    const navigationRoot = navigationTemplate?.content ?? document;
    for (const name of ['home', 'products', 'orders', 'methods', 'settings'] as const) {
      const node = navigationRoot.querySelector(`[data-admin-nav="${name}"]`);
      if (node) node.textContent = snapshot.t(`admin-shell:navigation.${name}`);
    }
    // App Bridge can read navigation outside the iframe; CSS hiding alone cannot gate registration.
    if (navigationTemplate) navigationTemplate.replaceWith(navigationTemplate.content);
    document
      .querySelector('[data-admin-failure-heading]')
      ?.setAttribute('heading', snapshot.t('admin-shell:failure.heading'));
    const failureBody = document.querySelector('[data-admin-failure-body]');
    if (failureBody) failureBody.textContent = snapshot.t('admin-shell:failure.body');
    document.getElementById('admin-route-skeleton')?.removeAttribute('aria-hidden');
    for (const [key, selector, attribute] of [
      ['admin-shell:unavailable.heading', '[data-admin-unavailable-page]', 'heading'],
      ['admin-shell:unavailable.bannerHeading', '[data-admin-unavailable-banner]', 'heading'],
      ['admin-shell:unavailable.recoveryHeading', '[data-admin-unavailable-recovery]', 'heading'],
      ['admin-shell:unavailable.body', '[data-admin-unavailable-body]', null],
      ['admin-shell:unavailable.recoveryBody', '[data-admin-unavailable-recovery-body]', null],
      ['admin-shell:unavailable.return', '[data-admin-unavailable-return]', null],
    ] as const) {
      const node = document.querySelector(selector);
      if (node && attribute) node.setAttribute(attribute, snapshot.t(key));
      else if (node) node.textContent = snapshot.t(key);
    }
    document.documentElement.dataset.adminLocaleReady = 'true';
    document.dispatchEvent(new Event('insignia:admin-locale-ready'));
  };
  controller.subscribe(syncMetadata);
  void controller
    .setLocale(readAdminLanguagePreference(document) ?? originalAdminHostLocale(document))
    .then(syncMetadata)
    .then(() => adoptRegionalFormat(document, controller));
  document.addEventListener(
    'click',
    (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event
        .composedPath()
        .find(
          (entry): entry is Element =>
            entry instanceof Element && entry.matches('a[href],s-link[href],s-button[href],s-clickable[href]'),
        );
      if (!link || link.hasAttribute('download') || link.getAttribute('target') === '_blank') return;
      const href = link.getAttribute('href');
      if (href) link.setAttribute('href', adminLocaleHref(href, document, originalAdminHostLocale(document)));
    },
    true,
  );
  document.defaultView?.addEventListener('pageshow', (event) => {
    if (event.persisted)
      void controller
        .setLocale(refreshAdminLanguagePreference(document) ?? originalAdminHostLocale(document))
        .then(syncMetadata);
  });
  document.defaultView?.addEventListener('storage', (event) => {
    if (event.key !== ADMIN_LANGUAGE_PREFERENCE_KEY && event.key !== null) return;
    const owner = document as LocalizedDocument;
    owner[preferenceSlot] = parseLanguagePreference(event.newValue);
    owner[preferenceStorageSlot] = 'durable';
    void controller.setLocale(owner[preferenceSlot] ?? originalAdminHostLocale(document)).then(syncMetadata);
  });
}
