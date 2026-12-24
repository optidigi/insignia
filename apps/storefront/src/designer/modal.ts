import type { MerchantCustomerWordingView } from '@insignia/contracts';
import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import {
  customerBrowserLanguages,
  resolveCustomerHostLocale,
} from '../../../../frontend/designer/src/customer-language-policy.ts';
import { readCustomerLanguagePreference } from '../../../../frontend/designer/src/customer-language-preference.ts';
import primitives from '../../../../frontend/designer/src/primitives.css?inline';
import theme from '../../../../frontend/designer/src/theme.css?inline';
import { readThemePreference, resolveThemePreference } from '../../../../frontend/designer/src/theme-preference.ts';
import { holdBackEntry, releaseBackEntry } from './back-entry.ts';
import { prepareLanguageWithin } from './language-wait.ts';

/** Why customizing is impossible now, by the code of the failure that says so. Any other failure can be tried again. */
const REFUSALS = {
  UNSUPPORTED_MARKET: 'customer:recovery.impossibleMarket',
  COMPANY_BUYER: 'customer:recovery.impossibleCompany',
  /** The shop's plan leaves the product out (#1332), or the shop has none. */
  ENTITLEMENT_DENIED: 'customer:recovery.notCustomizableNow',
  /** Shopify no longer has the product, or not for sale. */
  PRODUCT_UNAVAILABLE: 'customer:recovery.notCustomizableNow',
  /** The product has no live customization: taken off, or being published again (#1222). */
  NOT_FOUND: 'customer:recovery.notCustomizableNow',
  /** The cart's item isn't this session's to change (#340). */
  OTHER_SESSION: 'customer:recovery.otherSession',
  ITEM_GONE: 'customer:recovery.itemGone',
} as const;
export const designerRefusal = (code: keyof typeof REFUSALS) =>
  Object.assign(new Error('Customization refused'), { code });

/** The Designer's language for a host page locale: the buyer's own choice first, then the page, then the browser. */
export function designerLocale(hostLocale?: string): string {
  return readCustomerLanguagePreference() ?? resolveCustomerHostLocale(hostLocale, customerBrowserLanguages());
}
/**
 * Loads the catalog of the buyer's Designer language (each language but English is its own chunk). Await it before
 * creating a modal or frame; if it cannot load within LANGUAGE_WAIT_LIMIT_MS, they read English.
 */
export function prepareDesignerLanguage(hostLocale?: string): Promise<void> {
  return prepareLanguageWithin(designerLocale(hostLocale));
}
/** Whether the buyer's Designer language is loaded here, so a modal created now reads it (English always is). */
export function designerLanguageReady(hostLocale?: string): boolean {
  const locale = designerLocale(hostLocale);
  return createCustomerTranslator(locale).lang.split('-')[0] === locale.split('-')[0];
}

// Modal handoff can briefly have two owners (opening loader, then the frame).
// Restore the theme's exact scroll style only when the last owner closes.
const owners = new Set<HTMLDialogElement>();
let previousOverflow = '';
/** The Designer's own question before closing (`.close-dialog` in style.css), over the dimmed store page. */
const BOX =
  '.designer-box{height:100%;display:grid;padding:16px;overflow:auto;overscroll-behavior:contain;background:var(--backdrop);animation:insignia-box .15s}.designer-box section{width:min(440px,100%);margin:auto;padding:24px;border:1px solid var(--line);border-radius:12px;background:var(--surface);color:var(--text);box-shadow:0 25px 100px var(--shadow-dialog)}.designer-box h1{margin-bottom:16px;font-size:20px;font-weight:600;line-height:1.3;letter-spacing:-.4px}.designer-box p{color:var(--text-description);font-size:14px;line-height:1.6}.designer-box-actions{margin-top:24px;display:flex;justify-content:flex-end;gap:8px}.designer-box-actions button{width:auto;min-height:44px;padding:10px 16px}@media(max-width:480px){.designer-box-actions{flex-direction:column-reverse}.designer-box-actions button{width:100%}}@keyframes insignia-box{from{background:var(--surface-preview)}}@media(prefers-reduced-motion:reduce){.designer-box{animation:none}}';
export function createDesignerModal(input: {
  locale?: string;
  initiallyHidden?: boolean;
  title?: string;
  wording?: MerchantCustomerWordingView;
  onCancel(): void;
  onRetry?(): void;
}) {
  const locale = designerLocale(input.locale);
  const { t } = createCustomerTranslator(locale, { wordingOverlay: input.wording?.overlays[locale] ?? null });
  let focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let cancel = input.onCancel;
  let settled: (() => void) | undefined;
  const dialog = document.createElement('dialog');
  let name = input.title ?? t('customer:startup.loading');
  dialog.setAttribute('aria-label', name);
  dialog.style.cssText =
    'position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;padding:0;background:Canvas;color:CanvasText;overflow:hidden;';
  const loading = document.createElement('div');
  // Theme rules can hide this empty light-DOM element despite its shadow content.
  loading.style.display = 'block';
  loading.dataset.theme = resolveThemePreference(
    readThemePreference(),
    window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const shadow = loading.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `${theme.replaceAll(/:root(\[data-theme="(?:light|dark)"\])/g, ':host($1)').replaceAll(':root', ':host')}\n${primitives.replaceAll(':root', ':host')}\n:host{position:absolute;inset:0;display:block;font-family:"Inter Variable",Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}[hidden]{display:none!important}h1,p{margin:0}.designer-loading-header{height:72px;padding:0 28px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line);background:var(--surface)}.designer-loading-header h1{font-size:16px;line-height:1.3}.designer-loading-state{height:calc(100% - 72px);display:grid;place-items:center;background:var(--surface-preview);color:var(--text)}.designer-loading-state section{display:grid;gap:16px;justify-items:center}.designer-loading-state [role=status]{display:flex;align-items:center;gap:12px;font-size:14px;color:var(--muted)}.designer-loading-state [role=status]::before{content:'';width:18px;height:18px;border:2px solid var(--line);border-right-color:var(--accent);border-radius:50%;animation:insignia-pending-spin .7s linear infinite}@keyframes insignia-pending-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.designer-loading-state [role=status]::before{animation:none}}${BOX}`;
  const main = document.createElement('main');
  main.className = 'designer-loading-state';
  const panel = document.createElement('section');
  main.append(panel);
  shadow.append(style);
  const header = document.createElement('header');
  header.className = 'designer-loading-header';
  const heading = document.createElement('h1');
  heading.textContent = name;
  header.append(heading);
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  message.textContent = t('customer:startup.loading');
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'secondary-button';
  close.textContent = t('customer:chrome.closeCustomizer');
  close.onclick = () => cancel();
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'primary-button';
  retry.hidden = true;
  retry.textContent = t('customer:startup.retry');
  retry.onclick = () => input.onRetry?.();
  header.append(close);
  panel.append(message, retry);
  shadow.append(header, main);
  dialog.append(loading);
  // Escape must do exactly what the close control does. A handled keydown inside
  // the dialog never becomes a native close request.
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    cancel();
  });
  dialog.addEventListener('cancel', (event) => {
    // An uncancelable request (a repeated Escape or system back without new user
    // activation) closes natively; the close backstop below routes that one.
    if (!event.cancelable) return;
    event.preventDefault();
    cancel();
  });
  // Backstop: browsers may still close the dialog natively (focus outside it, system
  // back). While it is owned, reopen it and route the request through the decision.
  dialog.addEventListener('close', () => {
    if (dialog.open || !owners.has(dialog) || !dialog.isConnected) return;
    dialog.showModal();
    cancel();
  });
  if (input.initiallyHidden) {
    dialog.style.display = 'block';
    dialog.style.visibility = 'hidden';
    dialog.style.opacity = '0';
    dialog.style.pointerEvents = 'none';
    dialog.inert = true;
  }
  document.body.append(dialog);
  function show() {
    if (!dialog.isConnected) return false;
    if (!dialog.open) focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.style.removeProperty('display');
    dialog.style.removeProperty('visibility');
    dialog.style.removeProperty('opacity');
    dialog.style.removeProperty('pointer-events');
    dialog.inert = false;
    if (!owners.size) previousOverflow = document.documentElement.style.overflow;
    owners.add(dialog);
    document.documentElement.style.overflow = 'hidden';
    if (!dialog.open) dialog.showModal();
    holdBackEntry(dialog, () => cancel());
    return true;
  }
  function hide() {
    settled?.();
    if (dialog.open) dialog.close();
    const owned = owners.delete(dialog);
    if (owned) releaseBackEntry(dialog);
    if (owned && !owners.size) {
      document.documentElement.style.overflow = previousOverflow;
      if (focused?.isConnected) focused.focus();
    }
  }
  if (!input.initiallyHidden) {
    show();
    close.focus();
  }
  return {
    dialog,
    setCancelHandler(handler: () => void) {
      cancel = handler;
    },
    onSettled(handler: () => void) {
      settled = handler;
    },
    setTitle(title: string) {
      name = title;
      // The box keeps its own title when the product's answer comes later.
      if (header.hidden) return;
      heading.textContent = title;
      dialog.setAttribute('aria-label', title);
    },
    show,
    hide,
    loaded() {
      settled?.();
      loading.hidden = true;
      loading.style.display = 'none';
      dialog.setAttribute('aria-label', name);
      dialog.style.background = 'Canvas';
    },
    /** Shows why customizing is impossible, or another try when `error` doesn't say. */
    failed(error?: unknown) {
      settled?.();
      const code = String((error as { code?: unknown } | null | undefined)?.code);
      const reason = Object.hasOwn(REFUSALS, code) ? REFUSALS[code as keyof typeof REFUSALS] : undefined;
      heading.textContent = t(
        !reason
          ? 'customer:startup.failureTitle'
          : code === 'OTHER_SESSION' || code === 'ITEM_GONE'
            ? 'customer:recovery.cantEdit'
            : 'customer:recovery.impossible',
      );
      dialog.setAttribute('aria-label', heading.textContent);
      message.setAttribute('role', 'alert');
      message.textContent = t(reason ?? 'customer:startup.failure');
      close.textContent = t('common:actions.close');
      retry.hidden = !!reason || !input.onRetry;
      if (retry.hidden) close.className = 'primary-button';
      const actions = document.createElement('div');
      actions.className = 'designer-box-actions';
      actions.append(close, retry);
      panel.replaceChildren(heading, message, actions);
      header.hidden = true;
      main.className = 'designer-box';
      loading.style.background = dialog.style.background = 'transparent';
      if (dialog.open) (retry.hidden ? close : retry).focus();
    },
    destroy() {
      // A theme that replaced the whole page body took the dialog with it, but not its scroll lock or history entry.
      if (!dialog.isConnected && !owners.has(dialog)) return;
      hide();
      dialog.remove();
    },
  };
}
