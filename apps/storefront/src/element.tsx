import type { BuyerConfig } from './buyer';
import { adoptTabSession, proxyBasePattern, readBuyerSession, sharedBuyerStorage } from './buyer-session';
import type { trackCartFocus } from './cart-focus';
import { isCustomized, LEGACY_QUOTE, LINE, shownLabel } from './cart-line';
import {
  type CartJsLine,
  type CartReviewReason,
  cartReviewReason,
  customizedLineNeedsReview,
  signedLine,
} from './cart-review';
import type { createCartRows } from './cart-rows';
import type { mountLiveDesigner } from './designer/controller';

type LiveDesigner = Awaited<ReturnType<typeof mountLiveDesigner>>;

import type { createDesignerModal } from './designer/modal';
import { connectThemeIntegration, styleThemeTrigger } from './theme-integration';

// The modal brings Preact, localization and theme preference; product pages load it
// only on buyer intent (hover, focus, first touch/press) or click, never with this entry (#653). It resolves once
// the buyer's Designer language is loaded too (English otherwise), so the modal never opens in the wrong one.
const loadDesignerModal = (locale: string) =>
  import('./designer/modal').then(async (modal) => {
    await modal.prepareDesignerLanguage(locale);
    return modal;
  });
// Touch devices have no hover: the first press is the earliest intent, ahead of its click.
const intentEvents = ['pointerenter', 'focus', 'pointerdown', 'touchstart'] as const;
// The open Designer's context: a change discards a prepared or retained Designer.
const contextAttributes = [
  'product-id',
  'proxy-base',
  'country',
  'market-id',
  'language',
  'cart-root',
  'store-name',
  'repair',
  'unavailable-variant-ids',
  'variant-ids',
  'company-location',
];
// Shadow styles yield to the theme's own disabled-button rules on the slotted trigger.
const shadowStyle =
  '::slotted([slot="trigger"][aria-disabled="true"]){cursor:not-allowed;opacity:.5}::slotted([slot="availability"]){display:block;margin-block-start:.5em}';
let availabilityReasons = 0;
// Attributes that decide whether a sold-out Customise is disabled or explains an unsupported context instead.
const marketAttributes = ['sold-out', 'repair', 'product-id', 'proxy-base', 'country', 'market-id'];
// Every chunk the open path needs (modal, buyer, controller, frame host, frame entry and their imports), written
// here by the build. Fetching them together replaces a chain of round trips; a source host has none.
const openPathChunks: string = '__INSIGNIA_OPEN_PATH_CHUNKS__';
// Each Designer language but English is its own chunk ({language: file}, also written by the build): the buyer's
// language is fetched with the open path, and no other.
const localeChunks: string = '__INSIGNIA_LOCALE_CHUNKS__';
function preloadModule(file: string) {
  const href = new URL(file, import.meta.url).href;
  if (
    [...document.head.querySelectorAll<HTMLLinkElement>('link[rel=modulepreload]')].some((link) => link.href === href)
  )
    return;
  const link = document.createElement('link');
  link.rel = 'modulepreload';
  link.href = href;
  document.head.append(link);
}
/** `locale` is the page's language; a language the buyer chose in the Designer before takes precedence, as there. */
function preloadOpenPath(locale: string) {
  if (!openPathChunks.startsWith('[')) return;
  let language = locale;
  try {
    // The key of readCustomerLanguagePreference (frontend/designer/src/customer-language-preference.ts), read here
    // directly so the always-loaded bundle imports nothing from the localization package. Only a preload hint: a
    // wrong guess costs one unused chunk, and the Designer still loads the language it resolves itself.
    language = localStorage.getItem('insignia.customer.language.v1') || locale || navigator.language;
  } catch {}
  const file = (JSON.parse(localeChunks) as Record<string, string>)[language.slice(0, 2).toLowerCase()];
  for (const chunk of [...JSON.parse(openPathChunks), ...(file ? [file] : [])] as string[]) preloadModule(chunk);
}

/**
 * Nothing of the Designer loads with the page: presentation is prepared on buyer intent (pointer enter, focus,
 * first pointer/touch press on the trigger) and a cold click opens without it. Cart custody remains click-only.
 */
export class InsigniaBuyer extends HTMLElement {
  private static preparationOwner?: InsigniaBuyer;
  /** The signed cart line to open, when the buyer chose one (cart-rows.ts), and the link they used. */
  line?: string;
  opener?: HTMLElement;
  private readonly root = this.attachShadow({ mode: 'open' });
  private generation = 0;
  private liveFrame?: { open(): boolean | Promise<boolean>; destroy(): void };
  private mounting = false;
  private shown = false;
  private cancelOpening?: () => void;
  private stopBusy?: () => void;
  /** Set while the button reads "Unavailable" because the shop's plan leaves the product out (left-out.ts). */
  undoLeftOut?: () => void;
  /** A theme that wrote its own button back counts as a new button: it asks again. */
  private leftOut() {
    return !!this.undoLeftOut && !!this.querySelector('button[slot="trigger"][aria-disabled="true"]');
  }
  private readonly triggerClick = () => {
    if (!this.soldOut() && !this.leftOut()) void this.mount();
  };
  private readonly triggerIntent = () => {
    if (this.soldOut() || this.leftOut()) return;
    const locale = this.getAttribute('language') || document.documentElement.lang;
    preloadOpenPath(locale);
    void loadDesignerModal(locale).catch(() => {});
    this.prepare();
  };
  private preparation?: {
    context: string;
    controller: AbortController;
    source: Promise<BuyerConfig>;
    expiresAt: number;
    warm?: LiveDesigner;
    expiryTimer?: ReturnType<typeof setTimeout>;
    removeAssets?: () => void;
  };
  static get observedAttributes() {
    return [...contextAttributes, 'sold-out'];
  }
  private context() {
    return JSON.stringify([...contextAttributes.map((name) => this.getAttribute(name)), document.documentElement.lang]);
  }
  /** A Designer of this element is opening or on screen; replacing the element now would destroy it. */
  get inUse() {
    return this.mounting || this.shown;
  }
  /** The buyer left the Designer (or it could not open): the cart review may now replace this element. */
  private left(focus = true) {
    this.shown = false;
    if (focus) this.querySelector<HTMLButtonElement>('button[slot="trigger"]')?.focus();
    this.dispatchEvent(new Event('insignia-designer-left'));
  }
  private clearPreparation() {
    if (InsigniaBuyer.preparationOwner === this) InsigniaBuyer.preparationOwner = undefined;
    this.preparation?.controller.abort();
    this.preparation?.warm?.destroy();
    clearTimeout(this.preparation?.expiryTimer);
    this.preparation?.removeAssets?.();
    this.preparation = undefined;
  }
  /** Buyer intent: fetch public presentation and the Designer's immutable assets ahead of a likely click. */
  private prepare() {
    if (!this.isConnected || this.hasAttribute('repair') || this.mounting || this.liveFrame) return;
    const owner = InsigniaBuyer.preparationOwner;
    if (owner && owner !== this) {
      if (owner.mounting || owner.liveFrame) return;
      owner.clearPreparation();
    }
    const context = this.context();
    if (
      this.preparation?.context === context &&
      !this.preparation.controller.signal.aborted &&
      this.preparation.expiresAt > Date.now()
    )
      return;
    this.clearPreparation();
    const productId = this.getAttribute('product-id') ?? '';
    if (!/^[1-9][0-9]{0,19}$/.test(productId)) return;
    const controller = new AbortController();
    InsigniaBuyer.preparationOwner = this;
    const preparation = {
      context,
      controller,
      expiresAt: Date.now() + 60000,
      source: import('./buyer').then(async ({ createBuyerApi, noteAnswer }) => {
        const api = createBuyerApi({
          proxyBase: this.getAttribute('proxy-base') ?? '/apps/insignia',
          productId,
          country: this.getAttribute('country') ?? '',
          marketId: this.getAttribute('market-id') ?? undefined,
          companyLocationId: this.getAttribute('company-location') ?? undefined,
        });
        const source = await noteAnswer(this, api.config(controller.signal));
        // Presentation must not outlive a signed preview capability, even inside
        // the short advisory cache. Quotes/acceptance never use this as authority.
        for (const raw of Object.values(source.imageUrls)) {
          const url = new URL(raw);
          const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(url.searchParams.get('X-Amz-Date') ?? '');
          const seconds = Number(url.searchParams.get('X-Amz-Expires'));
          if (date && Number.isFinite(seconds) && seconds > 0) {
            const instant = Date.UTC(
              Number(date[1]),
              Number(date[2]) - 1,
              Number(date[3]),
              Number(date[4]),
              Number(date[5]),
              Number(date[6]),
            );
            preparation.expiresAt = Math.min(preparation.expiresAt, instant + seconds * 1000);
          }
        }
        if (
          controller.signal.aborted ||
          this.preparation !== preparation ||
          this.mounting ||
          preparation.expiresAt <= Date.now()
        )
          return source;
        preparation.expiryTimer = setTimeout(
          () => {
            if (this.preparation === preparation) this.clearPreparation();
          },
          Math.max(0, preparation.expiresAt - Date.now()),
        );
        const warm = await this.createController(source, true);
        if (controller.signal.aborted || this.preparation !== preparation || preparation.context !== this.context())
          warm.destroy();
        else preparation.warm = warm;
        return source;
      }),
      warm: undefined as LiveDesigner | undefined,
      expiryTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      removeAssets: undefined as (() => void) | undefined,
    };
    this.preparation = preparation;
    void preparation.source.catch(() => {
      if (this.preparation === preparation) this.clearPreparation();
    });
    void import('./designer/frame-host')
      .then(({ prewarmDesignerAssets }) => {
        if (controller.signal.aborted) return;
        preparation.removeAssets = prewarmDesignerAssets();
      })
      .catch(() => {});
    void import('./designer/controller').catch(() => {});
  }
  /**
   * Shopify reports no variant of this product for sale in the buyer's Market (the theme's `sold-out` reason). Like
   * the theme's own sold-out button, Customise stays visible and focusable but does nothing, and says why (#793).
   * A single sold-out variant does not disable it: the Designer warns and offers the product's other variants.
   * A context the shop's Insignia refuses takes precedence (see checkMarket).
   */
  private soldOut() {
    return this.hasAttribute('sold-out') && !this.hasAttribute('repair') && !this.marketRefused;
  }
  private marketRefused = false;
  private marketCheck = 0;
  /**
   * Shopify also reports every variant unavailable in a Market that cannot buy the product, untracked stock
   * included, so `sold-out` alone cannot tell that Market from a sell-out. When the shop's Insignia refuses the
   * storefront context (UNSUPPORTED_MARKET), that refusal is the reason: Customise stays enabled and opens the
   * localized explanation, as in any unsupported context (5.1.2). The answer comes from the session-less public
   * config read (contextSupport), made on page load only for a sold-out product and shared per context. Until it
   * answers, and after any answer but 422 UNSUPPORTED_MARKET, Sold out stands; a failed check is not repeated for
   * that context while the page lives, so theme re-renders do not re-ask.
   */
  private checkMarket() {
    const check = ++this.marketCheck;
    this.marketRefused = false;
    // Attributes arrive one by one: ask once they have settled, for the final context.
    queueMicrotask(() => {
      const productId = this.getAttribute('product-id') ?? '';
      if (check !== this.marketCheck || !this.isConnected || !this.soldOut() || !/^[1-9][0-9]{0,19}$/.test(productId))
        return;
      const context = {
        proxyBase: this.getAttribute('proxy-base') ?? '/apps/insignia',
        productId,
        country: this.getAttribute('country') ?? '',
        marketId: this.getAttribute('market-id') ?? undefined,
      };
      const key = contextKey(context);
      if (failedSoldOutChecks.has(key)) return;
      const apply = (refused: boolean | undefined) => {
        if (refused === undefined) failedSoldOutChecks.add(key);
        if (check !== this.marketCheck || !refused) return;
        this.marketRefused = true;
        this.syncAvailability();
      };
      const answer = contextSupport(context);
      if (typeof answer === 'boolean') apply(answer);
      else void answer.then(apply);
    });
  }
  private quietLabel = false;
  private syncAvailability() {
    const trigger = this.querySelector<HTMLButtonElement>('button[slot="trigger"]');
    let reason: HTMLElement | null = this.querySelector<HTMLElement>(':scope > [slot="availability"]');
    const described = new Set((trigger?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean));
    if (reason) described.delete(reason.id);
    // `sold-out-quiet` (the sticky add-to-cart copy) renders no reason block, which could break a one-row bar; the
    // reason is announced as part of the button's accessible name instead, and the visible text stays its prefix.
    const quiet = this.hasAttribute('sold-out-quiet');
    if (this.quietLabel && trigger) {
      trigger.removeAttribute('aria-label');
      this.quietLabel = false;
    }
    if (!trigger || !this.soldOut()) {
      reason?.remove();
      trigger?.removeAttribute('aria-disabled');
    } else if (quiet) {
      reason?.remove();
      reason = null;
      trigger.setAttribute('aria-disabled', 'true');
      trigger.setAttribute(
        'aria-label',
        `${trigger.textContent?.trim() ?? ''}, ${this.getAttribute('sold-out')?.trim() || 'Sold out'}`,
      );
      this.quietLabel = true;
    } else {
      if (!reason) {
        reason = document.createElement('span');
        reason.slot = 'availability';
        reason.id = `insignia-availability-${++availabilityReasons}`;
        this.append(reason);
      }
      reason.textContent = this.getAttribute('sold-out')?.trim() || 'Sold out';
      trigger.setAttribute('aria-disabled', 'true');
      described.add(reason.id);
    }
    if (described.size) trigger?.setAttribute('aria-describedby', [...described].join(' '));
    else trigger?.removeAttribute('aria-describedby');
  }
  attributeChangedCallback(name: string, previous: string | null, next: string | null) {
    if (previous === next || !this.isConnected) return;
    this.undoLeftOut?.();
    if (marketAttributes.includes(name)) {
      this.checkMarket();
      this.syncAvailability();
    }
    if (name === 'sold-out') return;
    this.generation++;
    this.cancelOpening?.();
    this.cancelOpening = undefined;
    this.mounting = false;
    this.shown = false;
    this.clearPreparation();
    this.liveFrame?.destroy();
    this.liveFrame = undefined;
  }
  connectedCallback() {
    this.generation++;
    this.style.display = 'contents';
    const button = this.querySelector<HTMLButtonElement>('button[slot="trigger"]') ?? document.createElement('button');
    button.type = 'button';
    button.slot = 'trigger';
    styleThemeTrigger(button, this);
    button.textContent ||= this.hasAttribute('repair')
      ? 'Review customized cart'
      : (this.getAttribute('trigger-label') ?? 'Customize this product');
    if (!button.parentNode) this.append(button);
    const slot = document.createElement('slot');
    slot.name = 'trigger';
    const availability = document.createElement('slot');
    availability.name = 'availability';
    const style = document.createElement('style');
    style.textContent = shadowStyle;
    this.root.replaceChildren(style, slot, availability);
    button.addEventListener('click', this.triggerClick);
    for (const event of intentEvents) button.addEventListener(event, this.triggerIntent, { passive: true });
    this.checkMarket();
    this.syncAvailability();
  }
  private async createController(
    source: BuyerConfig,
    initiallyHidden = false,
    modal?: ReturnType<typeof createDesignerModal>,
  ): Promise<LiveDesigner> {
    const generation = this.generation;
    const { mountLiveDesigner } = await import('./designer/controller');
    return mountLiveDesigner({
      initiallyHidden,
      modal,
      source,
      proxyBase: this.getAttribute('proxy-base') ?? '/apps/insignia',
      cartRoot: this.getAttribute('cart-root') ?? '/',
      country: this.getAttribute('country') ?? '',
      marketId: this.getAttribute('market-id') ?? '',
      companyLocationId: this.getAttribute('company-location') ?? undefined,
      locale: this.getAttribute('language') || document.documentElement.lang || 'en',
      storeName:
        this.getAttribute('store-name') ?? source.title ?? source.selectedSetup?.product.title ?? 'Customization',
      lineLabel: this.getAttribute('line-label') || undefined,
      storage: sessionStorage,
      repair: this.hasAttribute('repair'),
      line: this.line,
      productPageSelection: () => this.productPageSelection(),
      unavailableVariantIds: this.variantIds('unavailable-variant-ids'),
      listedVariantIds: this.variantIds('variant-ids'),
      isCurrent: () => generation === this.generation,
      onClose: () => this.left(),
      onError: () => this.unavailableNotice(),
    });
  }
  private variantIds(attribute: 'unavailable-variant-ids' | 'variant-ids') {
    return new Set((this.getAttribute(attribute) ?? '').split(',').filter((id) => /^[1-9][0-9]{0,19}$/.test(id)));
  }
  private unavailableNotice() {
    const notice = this.root.querySelector('[role=alert]') ?? document.createElement('p');
    notice.setAttribute('role', 'alert');
    notice.textContent = 'Customization unavailable';
    this.root.append(notice);
  }
  /** The trigger's busy state while the Designer opens. */
  private busy() {
    const trigger = this.opener ?? this.querySelector<HTMLButtonElement>('button[slot="trigger"]');
    const spinner = document.createElement('span');
    spinner.setAttribute('aria-hidden', 'true');
    spinner.setAttribute('data-insignia-loading', '');
    spinner.style.cssText =
      'display:inline-block;width:1em;height:1em;margin-inline-start:.5em;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:middle;';
    const icon = trigger?.querySelector<HTMLElement>('[data-insignia-theme-icon]');
    const iconDisplay = icon?.style.getPropertyValue('display') ?? '';
    const iconPriority = icon?.style.getPropertyPriority('display') ?? '';
    const animation = !matchMedia('(prefers-reduced-motion: reduce)').matches
      ? spinner.animate([{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }], {
          duration: 700,
          iterations: Infinity,
        })
      : undefined;
    trigger?.setAttribute('aria-busy', 'true');
    if (icon) {
      spinner.style.marginInlineStart = '0';
      icon.style.setProperty('display', 'none', 'important');
      icon.before(spinner);
    } else trigger?.append(spinner);
    let busyStopped = false;
    const stopBusy = () => {
      if (busyStopped) return;
      busyStopped = true;
      animation?.cancel();
      spinner.remove();
      if (icon) {
        if (iconDisplay) icon.style.setProperty('display', iconDisplay, iconPriority);
        else icon.style.removeProperty('display');
      }
      trigger?.removeAttribute('aria-busy');
    };
    this.stopBusy = stopBusy;
    return stopBusy;
  }
  /**
   * The variant and quantity chosen in this product's form, read when the Designer opens. Only a starting point for a
   * fresh design (#499): the Designer maps it to a variant it offers, and quotes still decide everything.
   */
  private productPageSelection() {
    const productId = this.getAttribute('product-id');
    const forms = [
      ...(this.closest('.shopify-section, section, product-info, main') ?? document).querySelectorAll<HTMLFormElement>(
        'form[action*="/cart/add"]',
      ),
    ];
    let variantId: string | undefined;
    let quantity = 1;
    for (const form of forms) {
      const product = form.querySelector<HTMLInputElement>('input[name="product-id"]')?.value;
      if (product && productId && product !== productId) continue;
      const value = form.querySelector<HTMLInputElement | HTMLSelectElement>('[name="id"]')?.value ?? '';
      if (!/^[1-9][0-9]{0,19}$/.test(value)) continue;
      variantId ??= value;
      if (value !== variantId) continue;
      // The quantity field may stand outside its form (`form` attribute), and a theme's instalments form, which can
      // come first, has none.
      const field = [...form.elements].find((control) => (control as HTMLInputElement).name === 'quantity') as
        | HTMLInputElement
        | undefined;
      const chosen = Number(field?.value);
      if (!field || !Number.isSafeInteger(chosen) || chosen < 1) continue;
      // The theme writes Shopify's purchase limits of the variant on the field.
      quantity = Math.max(Math.min(chosen, Number(field.max) || chosen), Number(field.min) || 1);
      break;
    }
    if (!variantId) {
      const fromUrl = new URLSearchParams(location.search).get('variant') ?? '';
      if (/^[1-9][0-9]{0,19}$/.test(fromUrl)) variantId = fromUrl;
    }
    return variantId ? { variantId, quantity } : undefined;
  }
  /** Shows an existing Designer again; true when nothing else is to be opened. */
  private async reopen(frame: NonNullable<InsigniaBuyer['liveFrame']>, generation: number) {
    this.liveFrame = frame;
    // A cart design re-reads its cart line before it is shown again (#397).
    this.mounting = true;
    const stopBusy = this.busy();
    let opened = false;
    try {
      opened = await frame.open();
    } finally {
      stopBusy();
      if (generation === this.generation) this.mounting = false;
    }
    if (opened && generation === this.generation) this.shown = true;
    if (opened || generation !== this.generation || this.liveFrame !== frame) return true;
    frame.destroy();
    this.liveFrame = undefined;
    return false;
  }
  private async mount() {
    if (this.mounting) return;
    const locale = this.getAttribute('language') || document.documentElement.lang;
    preloadOpenPath(locale);
    const generation = this.generation;
    if (this.liveFrame && (await this.reopen(this.liveFrame, generation))) return;
    const productId = this.getAttribute('product-id') ?? '';
    const proxyBase = this.getAttribute('proxy-base') ?? '/apps/insignia';
    if (!/^[1-9][0-9]{0,19}$/.test(productId)) {
      this.root.textContent = 'Customization unavailable';
      return;
    }
    const prepared =
      this.preparation?.context === this.context() &&
      !this.preparation.controller.signal.aborted &&
      this.preparation.expiresAt > Date.now()
        ? this.preparation
        : undefined;
    if (!prepared) this.clearPreparation();
    if (prepared?.warm?.ready) {
      const warm = prepared.warm;
      prepared.warm = undefined;
      this.clearPreparation();
      if (await this.reopen(warm, generation)) return;
    }
    this.mounting = true;
    const stopBusy = this.busy();
    let modal: Awaited<ReturnType<typeof loadDesignerModal>>;
    try {
      modal = await loadDesignerModal(locale);
    } catch {
      stopBusy();
      if (generation !== this.generation) return;
      this.mounting = false;
      this.unavailableNotice();
      this.left(false);
      return;
    }
    if (generation !== this.generation) {
      stopBusy();
      return;
    }
    const opening = new AbortController();
    opening.signal.addEventListener('abort', () => prepared?.controller.abort(), { once: true });
    const pending = modal.createDesignerModal({
      locale,
      onRetry: () => {
        opening.abort();
        this.generation++;
        // Once the frame adopts this shell, retire its listeners and timers too.
        this.liveFrame?.destroy();
        this.liveFrame = undefined;
        pending.destroy();
        this.mounting = false;
        void this.mount();
      },
      onCancel: () => {
        opening.abort();
        this.generation++;
        this.cancelOpening = undefined;
        pending.destroy();
        this.stopBusy?.();
        this.mounting = false;
        this.left();
      },
    });
    pending.onSettled(stopBusy);
    let adopted = false;
    const loadingTimeout = setTimeout(() => pending.failed(), 10000);
    this.cancelOpening = () => {
      clearTimeout(loadingTimeout);
      opening.abort();
      pending.destroy();
    };
    try {
      const { createBuyerApi, noteAnswer } = await import('./buyer');
      const country = this.getAttribute('country') ?? '';
      const api = createBuyerApi({
        proxyBase,
        productId,
        country,
        // Cart repair sends the Market too: an unsupported context is then known before anything opens (below).
        marketId: this.getAttribute('market-id') ?? undefined,
        companyLocationId: this.getAttribute('company-location') ?? undefined,
      });
      const candidate = prepared ? await prepared.source : undefined;
      const source =
        candidate && prepared && prepared.expiresAt > Date.now()
          ? candidate
          : await noteAnswer(this, api.config(opening.signal));
      if (generation !== this.generation) return;
      {
        let controller = prepared?.warm;
        if (prepared) prepared.warm = undefined;
        if (controller) {
          controller.destroy();
          controller = undefined;
        }
        if (!controller) {
          controller = await this.createController(source, false, pending);
          adopted = true;
        }
        if (generation !== this.generation) {
          controller.destroy();
          return;
        }
        this.liveFrame = controller;
        this.shown = true;
        return;
      }
    } catch (error) {
      if (opening.signal.aborted || generation !== this.generation) return;
      pending.failed(error);
      // Keep ownership with the element until the shopper closes the message.
      this.liveFrame = { open: pending.show, destroy: pending.destroy };
      this.shown = true;
      pending.setCancelHandler(() => {
        this.liveFrame = undefined;
        pending.destroy();
        this.left();
      });
      adopted = true;
    } finally {
      if (this.preparation === prepared) this.clearPreparation();
      clearTimeout(loadingTimeout);
      if (!adopted) {
        pending.destroy();
        stopBusy();
      }
      if (generation === this.generation) {
        this.mounting = false;
        this.cancelOpening = undefined;
      }
    }
  }
  disconnectedCallback() {
    this.generation++;
    this.undoLeftOut?.();
    this.clearPreparation();
    this.cancelOpening?.();
    this.cancelOpening = undefined;
    this.mounting = false;
    this.shown = false;
    this.stopBusy?.();
    const trigger = this.querySelector<HTMLButtonElement>('button[slot="trigger"]');
    trigger?.removeEventListener('click', this.triggerClick);
    for (const event of intentEvents) trigger?.removeEventListener(event, this.triggerIntent);
    this.liveFrame?.destroy();
    this.liveFrame = undefined;
    this.root.replaceChildren();
  }
}
if (!customElements.get('insignia-buyer')) customElements.define('insignia-buyer', InsigniaBuyer);

const CART_MUTATION = /\/cart\/(?:add|change|update|clear)(?:\.js)?$/;
/** Whether this browser still holds a buyer session that may own the cart's accepted sets. */
function hasBuyerSession(proxyBase: string) {
  const storage = sharedBuyerStorage();
  return !!(readBuyerSession(storage, proxyBase) ?? adoptTabSession(storage, proxyBase));
}

/**
 * Rendered and not hidden. A closed theme cart drawer keeps its checkout button laid out but `visibility: hidden`
 * (Dawn), and it often comes first in the document, so layout alone would pick the drawer on the cart page.
 */
function isShown(element: HTMLElement): boolean {
  if (element.getClientRects().length === 0) return false;
  return typeof element.checkVisibility === 'function'
    ? element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    : getComputedStyle(element).visibility !== 'hidden';
}

/** Theme containers that list cart lines: cart forms and Dawn/Horizon-style cart page and drawer elements. */
const CART_LINES = 'form[action$="/cart"], cart-items, cart-drawer-items, cart-items-component, [data-cart-items]';

/**
 * Whether the shop's Insignia serves a storefront context, per product, country and Market: `true` when the public
 * config read answers 422 UNSUPPORTED_MARKET, `false` when it answers 200. The context cannot change without a page
 * load, so an answer holds for the page; a pending read is shared. Anything else (another status or code, network,
 * 429, timeout, an unreadable body) is no answer: it is forgotten so a later refresh asks again, and the notice keeps
 * the ordinary context wording meanwhile. The read mints no session and is a plain fetch: it loads neither the buyer
 * API nor its schemas, so a sold-out product page can ask on load (#653 budget).
 */
const contextAnswers = new Map<string, boolean | Promise<boolean | undefined>>();
type StorefrontContext = { proxyBase: string; productId: string; country: string; marketId?: string };
const contextKey = (input: StorefrontContext) =>
  JSON.stringify([input.proxyBase, input.productId, input.country, input.marketId ?? '']);
function contextSupport(input: StorefrontContext): boolean | Promise<boolean | undefined> {
  const key = contextKey(input);
  const known = contextAnswers.get(key);
  if (known !== undefined) return known;
  // The same URL as the buyer API's config read.
  const params = new URLSearchParams({ productId: input.productId });
  if (/^[A-Z]{2}$/.test(input.country)) params.set('country', input.country);
  if (input.marketId !== undefined) params.set('marketId', input.marketId);
  // The buyer API accepts only these, so a page-load answer always matches what a click would get.
  const asked = (
    proxyBasePattern.test(input.proxyBase) && /^[1-9][0-9]{0,19}$/.test(input.productId)
      ? fetch(`${input.proxyBase}/v1/config?${params}`, {
          // Shopify's storefront access gate needs its same-origin cookie.
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: { Accept: 'application/json' },
        }).then(
          async (response) => {
            if (response.ok) {
              // Only the status matters: the presentation is not needed here.
              void response.body?.cancel().catch(() => {});
              return false;
            }
            if (response.status !== 422) return undefined;
            const body: unknown = await response.json().catch(() => null);
            return (body as { code?: unknown } | null)?.code === 'UNSUPPORTED_MARKET' ? true : undefined;
          },
          () => undefined,
        )
      : Promise.resolve(undefined)
  ).then((answer) => {
    if (answer === undefined) contextAnswers.delete(key);
    else contextAnswers.set(key, answer);
    return answer;
  });
  contextAnswers.set(key, asked);
  return asked;
}
/** Contexts whose sold-out check failed: Sold out stands for the page lifetime instead of re-asking on re-render. */
const failedSoldOutChecks = new Set<string>();
export class InsigniaCartRepair extends HTMLElement {
  private abort?: AbortController;
  private observer?: PerformanceObserver;
  /** Themes re-render cart markup after their own fetches; markers and the moved notice are restored afterwards. */
  private mutations?: MutationObserver;
  private frame = 0;
  private lines: CartJsLine[] = [];
  /** The keys of the lines that can't be ordered anymore. */
  private goneKeys: readonly string[] = [];
  /** Marks the theme's rows and links them to the Designer. Loaded once the cart holds a customized item. */
  private rows?: ReturnType<typeof createCartRows>;
  private loadingRows?: Promise<ReturnType<typeof createCartRows> | undefined>;
  /** Every customized item has its own link on this page. */
  private linked = false;
  /** `gone`: how many items can't be ordered anymore. */
  private entry?: {
    productId: string;
    reason?: CartReviewReason;
    unsupported?: boolean;
    gone?: number;
  };
  /** What the last Add took out besides its own item. This view of the cart page says it; the next one doesn't. */
  private removed?: string;
  /** `lines` is the cart as it is now: no newer read is under way or failed. */
  private current = false;
  /** The review entry. On the cart page it sits above the theme's checkout controls, outside this element. */
  private notice?: HTMLElement;
  /** The entry's Designer is open for a product the review has moved on from, or that left the cart. */
  private entryOutdated = false;
  /** A renewal or removal from the notice is under way. */
  private renewing = false;
  private removeFailed = false;
  private renewFailed = false;
  /** The stored session's cart-state called the cart's set renewable at the last load. */
  private renewableNow = false;
  /** This element has read the cart: the page's `cart-clean` hint describes an older cart from then on. */
  private hasRead = false;
  private readonly refresh = () => this.load();
  /** The browser shows the page again as it was left, as with Back from checkout. */
  private readonly restored = ({ persisted }: PageTransitionEvent) => {
    if (persisted && this.lines.some(isCustomized)) this.load(true);
  };
  /** Puts keyboard focus back in the cart after a removed line took it away. Loaded once focus enters the cart lines. */
  private cartFocus?: ReturnType<typeof trackCartFocus>;
  private readonly focused = ({ target }: FocusEvent) => {
    const lines = this.lines.length;
    if (!this.lines.some(isCustomized) || !(target instanceof HTMLElement) || !target.closest(CART_LINES)) return;
    void import('./cart-focus')
      .then(({ trackCartFocus }) => {
        this.cartFocus ??= trackCartFocus(CART_LINES, isShown);
        this.cartFocus.entered(target, lines);
      })
      .catch(() => {});
  };
  connectedCallback() {
    document.addEventListener('focusin', this.focused);
    window.addEventListener('insignia-cart-updated', this.refresh);
    window.addEventListener('pageshow', this.restored);
    if (typeof MutationObserver === 'function') {
      this.mutations = new MutationObserver(() => {
        if (this.frame || !(this.cartFocus || this.lines.some(isCustomized))) return;
        this.frame = requestAnimationFrame(() => {
          this.frame = 0;
          this.restore();
        });
      });
      this.mutations.observe(document.body, { childList: true, subtree: true });
    }
    // Native theme quantity/remove controls change the cart without an Insignia event. `buffered` also reports a
    // change the theme made before this element started (the bootstrap can start it late on pages that do not
    // need Insignia at once).
    if (typeof PerformanceObserver === 'function') {
      const observer = new PerformanceObserver((list) => {
        if (list.getEntries().some((entry) => CART_MUTATION.test(new URL(entry.name, location.href).pathname)))
          this.load();
      });
      try {
        observer.observe({ type: 'resource', buffered: true });
        this.observer = observer;
      } catch {
        /* Resource timing unavailable: Insignia events still refresh. */
      }
    }
    // The theme's Liquid marks a cart with no designed line and no leftover quote `cart-clean`: there is nothing to
    // mark, review or clear, so the first read is skipped. A page from the history cache may show an older cart, and
    // a reconnected element may have seen the cart change, so both read anyway. Every later cart change still reads
    // (above and `insignia-cart-updated`).
    const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!this.hasAttribute('cart-clean') || this.hasRead || navigation?.type === 'back_forward') this.load();
  }
  private load(restored = false) {
    // Renewal's own verified cart writes pass through transient states; it reloads when settled.
    if (this.renewing) return;
    this.hasRead = true;
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    const cartRoot = this.getAttribute('cart-root') ?? '/';
    if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(cartRoot)) return;
    this.current = false;
    void fetch(`${cartRoot}cart.js`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Cart unavailable');
        const cart = (await response.json()) as {
          items?: CartJsLine[];
          attributes?: Record<string, unknown>;
          currency?: string;
        };
        if (controller.signal.aborted || this.abort !== controller) return;
        // The browser kept a restored page's rows: they are certain only when the cart still says the same.
        const said = (lines: CartJsLine[]) =>
          String(lines.map((line) => [line.key, line.variant_id, shownLabel(line)]));
        const before = said(this.lines);
        this.lines = cart.items ?? [];
        this.current = !restored || said(this.lines) === before;
        const customized = this.lines.filter(isCustomized);
        if (customized.length) {
          this.rows = await this.loadRows();
          if (controller.signal.aborted || this.abort !== controller) return;
        }
        this.markLines();
        this.cartFocus?.changed(this.lines.length);
        const context = {
          currency: typeof cart.currency === 'string' ? cart.currency : undefined,
          country: this.getAttribute('country') ?? undefined,
          marketId: this.getAttribute('market-id') ?? undefined,
          companyLocationId: this.getAttribute('company-location') ?? undefined,
        };
        let reason = cartReviewReason(customized, context);
        // A restored page can have an old country and Designer, which only loading it again corrects. An open Designer or
        // a running renewal keeps the page.
        if (
          restored &&
          reason &&
          !this.renewing &&
          ![...document.querySelectorAll<InsigniaBuyer>('insignia-buyer')].some((buyer) => buyer.inUse)
        )
          return location.reload();
        // On a product page the entry opens that product's design, not the newest one in the cart.
        const onPage = customized.filter((line) => String(line.product_id) === this.getAttribute('page-product-id'));
        const line = [...onPage, ...customized].find(customizedLineNeedsReview) ?? onPage[0] ?? customized[0];
        // The cart is fine as far as the page can see: what stands there needn't wait for the server.
        if (!reason && !this.entry?.gone) {
          this.renewFailed = this.removeFailed = false;
          this.entry = line && { productId: String(line.product_id) };
          this.showEntry();
        }
        if (line) {
          const productId = String(line.product_id);
          // Only the server knows that customization was taken off (#1387). Asking never mints a session, and no answer
          // says nothing about an item.
          const input = this.standingInput(productId);
          const standing =
            reason || (input.session && this.onCartPage())
              ? await import('./renewal')
                  .then(({ cartStandingOnce }) => cartStandingOnce(input, this.lines, restored))
                  .catch(() => undefined)
              : undefined;
          const renewable = reason === 'expired' && !this.renewFailed && !!standing?.renewable;
          if (controller.signal.aborted || this.abort !== controller) return;
          this.renewableNow = renewable;
          // Its last day may not be over yet: without a renewal the notice names what else can be the cause.
          if (reason === 'expired' && !renewable && !this.renewFailed)
            reason = cartReviewReason(customized, context, 0) ?? reason;
          const gone = standing?.gone;
          if (gone) reason ??= 'changed';
          this.goneKeys = standing?.goneKeys ?? [];
          this.markLines();
          // A changed context the shop's Insignia does not serve (#609's UNSUPPORTED_MARKET) cannot be repaired by
          // re-quoting: the notice says so. The notice shows the context wording at once and
          // swaps the text when the (page-lifetime, shared) support answer arrives.
          const support =
            reason === 'context' && !gone
              ? contextSupport({
                  proxyBase: this.getAttribute('proxy-base') ?? '/apps/insignia',
                  productId,
                  country: this.getAttribute('country') ?? '',
                  marketId: this.getAttribute('market-id') ?? undefined,
                })
              : undefined;
          this.entry = { productId, reason, unsupported: support === true, gone };
          this.showEntry();
          if (support instanceof Promise)
            void support.then((unsupported) => {
              if (!unsupported || controller.signal.aborted || this.abort !== controller) return;
              this.entry = { productId, reason, unsupported, gone };
              this.showEntry();
            });
          return;
        }
        this.entry = undefined;
        this.showEntry();
        if (!this.entryOutdated && cart.attributes?.[LEGACY_QUOTE])
          void import('./renewal')
            .then(({ clearStaleQuote }) => clearStaleQuote(cartRoot, controller.signal))
            .catch(() => {});
      })
      .catch(() => {
        // Rows drawn since then have no link: the button is the way in.
        if (controller.signal.aborted || this.abort !== controller) return;
        this.linked = false;
        this.showEntry();
      });
  }
  private loadRows() {
    this.loadingRows ??= import('./cart-rows')
      .then(({ createCartRows, takeRemoved }) => {
        if (this.onCartPage()) this.removed ??= takeRemoved(this);
        return createCartRows({
          cartLine: { isCustomized, LINE, shownLabel },
          containers: CART_LINES,
          labels: {
            customized: this.getAttribute('line-label') ?? 'Customized',
            review: this.getAttribute('line-review-label') ?? 'Customized · needs review',
            gone: this.getAttribute('line-gone-label') ?? 'Can’t be ordered anymore',
            edit: this.getAttribute('line-edit-label') ?? 'Edit customization',
          },
          needsReview: customizedLineNeedsReview,
          isGone: (key) => this.goneKeys.includes(key),
          isShown,
          prepare: () => {
            const locale = document.documentElement.lang;
            preloadOpenPath(locale);
            void loadDesignerModal(locale).catch(() => {});
          },
          createBuyer: (productId) => this.createBuyer(productId),
        });
      })
      .catch(() => {
        this.loadingRows = undefined;
        return undefined;
      });
    return this.loadingRows;
  }
  private markLines() {
    const linked = this.rows?.mark(this.lines, this.current);
    if (this.current) this.linked = !!linked;
  }
  /** After a theme re-render: re-mark lines, put a removed review entry back and find lost focus a place. */
  private restore() {
    if (!this.isConnected) return;
    const { linked } = this;
    this.markLines();
    if (linked !== this.linked) this.showEntry();
    if (this.notice && !this.notice.isConnected) this.placeNotice(this.notice);
    this.cartFocus?.restore();
  }
  private onCartPage() {
    return location.pathname.replace(/\/+$/, '') === `${this.getAttribute('cart-root') ?? '/'}cart`;
  }
  /**
   * Items that need review have an entry on every page. Otherwise it is the cart page's: for an item without a link, for
   * items that can't be ordered anymore, and once for those an Add took out (#1301).
   */
  private showEntry() {
    const { entry } = this;
    if (entry && (this.onCartPage() ? entry.reason || !this.linked || this.removed : entry.reason && !entry.gone))
      return this.render(entry);
    // As in render(): an open Designer keeps its entry until the buyer leaves it.
    this.entryOutdated = !!this.notice?.querySelector<InsigniaBuyer>('insignia-buyer')?.inUse;
    if (!this.entryOutdated) this.clearNotice();
  }
  /** A Designer for the cart's own items. */
  private createBuyer(productId: string) {
    const buyer = document.createElement('insignia-buyer') as InsigniaBuyer;
    for (const attribute of ['proxy-base', 'cart-root', 'country', 'market-id', 'company-location', 'line-label']) {
      const value = this.getAttribute(attribute);
      if (value) buyer.setAttribute(attribute, value);
    }
    buyer.setAttribute('product-id', productId);
    buyer.setAttribute('repair', '');
    return buyer;
  }
  /**
   * On the cart page the review entry goes right above the visible checkout controls, so it is seen next to the
   * cart lines and comes before checkout in keyboard order. Elsewhere, or when the theme has no recognizable
   * checkout button, it stays at this embed. It is placed once (or again after a theme re-render removed it):
   * moving it would reconnect the Designer element inside.
   */
  private placeNotice(notice: HTMLElement) {
    const checkout = this.onCartPage()
      ? [...document.querySelectorAll<HTMLElement>('button[name="checkout"], input[name="checkout"]')].find(
          (button) => isShown(button) && !button.closest('insignia-cart-repair'),
        )
      : undefined;
    const group = checkout?.parentElement;
    const anchor = group && !['FORM', 'BODY'].includes(group.tagName) ? group : checkout;
    if (anchor) anchor.before(notice);
    else this.replaceChildren(notice);
    this.styleNotice(notice);
  }
  /**
   * Only a changed cart needs a prominent box; otherwise the entry stays inline. The box floats over the page only
   * at this embed. Above checkout it stays in the page: a theme may give that column a stacking context of its own,
   * and later sections would then cover a floating box.
   */
  private styleNotice(notice: HTMLElement) {
    const needsReview = notice.hasAttribute('data-needs-review');
    const gone = notice.hasAttribute('data-gone');
    const floating = needsReview && notice.parentElement === this;
    const boxed = needsReview || !!this.removed;
    Object.assign(notice.style, {
      position: floating ? 'fixed' : '',
      insetInline: floating ? '1rem' : '',
      bottom: floating ? '1rem' : '',
      zIndex: floating ? '20' : '',
      maxWidth: floating ? '32rem' : '',
      marginInline: floating ? 'auto' : '',
      boxShadow: floating ? '0 0.5rem 1.5rem rgb(0 0 0 / 0.2)' : '',
      marginBlockEnd: floating ? '' : '1rem',
      padding: boxed ? '1rem' : '',
      // In the page, a light tint of the theme's own text colour: it suits light and dark themes.
      background: floating ? 'Canvas' : boxed ? 'color-mix(in srgb, currentColor 7%, transparent)' : '',
      color: floating ? 'CanvasText' : '',
      borderRadius: boxed ? '0.5rem' : '',
      display: gone ? 'flex' : 'block',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: gone ? '0.75rem 1rem' : '',
      textAlign: boxed ? 'start' : '',
      lineHeight: boxed ? '1.5' : '',
      overflowWrap: 'anywhere',
    });
  }
  private clearNotice() {
    this.notice?.remove();
    this.notice = undefined;
    this.replaceChildren();
  }
  private standingInput(productId: string) {
    const proxyBase = this.getAttribute('proxy-base') ?? '/apps/insignia';
    return {
      proxyBase,
      cartRoot: this.getAttribute('cart-root') ?? '/',
      productId,
      country: this.getAttribute('country') ?? '',
      marketId: this.getAttribute('market-id') ?? '',
      storage: sessionStorage,
      session: hasBuyerSession(proxyBase),
      signedLine,
    };
  }
  /** Renews the cart's prices, or takes out the items that can't be ordered anymore. */
  private async settle(entry: NonNullable<InsigniaCartRepair['entry']>) {
    if (this.renewing) return;
    this.renewing = true;
    this.render(entry);
    const input = this.standingInput(entry.productId);
    let settled = false;
    try {
      const { removeGoneItems, renewCartPrices } = await import('./renewal');
      settled = await (entry.gone ? removeGoneItems : renewCartPrices)(input);
    } catch {
      /* Nothing more is known: the notice says so. */
    } finally {
      this.renewing = false;
    }
    if (!this.isConnected) return;
    if (settled) {
      // Like the Designer, show Shopify's own cart as it is now.
      window.location.assign(`${input.cartRoot}cart`);
      return;
    }
    if (entry.gone) this.removeFailed = true;
    else this.renewFailed = true;
    this.render(entry);
    if (!entry.gone) this.notice?.querySelector<HTMLButtonElement>('insignia-buyer button[slot="trigger"]')?.focus();
    this.load();
  }
  /** Names the product when there is only one, and counts the items otherwise. */
  private goneMessage(gone: number) {
    const titles = this.lines.filter(({ key }) => key && this.goneKeys.includes(key)).map((line) => line.product_title);
    const [title] = titles;
    return title && titles.every((other) => other === title)
      ? (this.getAttribute('gone-message') ?? '[product] can’t be ordered anymore. Remove it to check out.').replace(
          '[product]',
          () => title,
        )
      : (
          this.getAttribute('gone-message-many') ??
          '[count] customized items can’t be ordered anymore. Remove them to check out.'
        ).replace('[count]', gone.toLocaleString(document.documentElement.lang || undefined));
  }
  private render(entry: NonNullable<InsigniaCartRepair['entry']>) {
    const { productId, reason, unsupported, gone = 0 } = entry;
    const needsReview = !!reason;
    if (needsReview) this.removed = '';
    /** Only what the last Add took out: there is nothing to do here. */
    const told = !needsReview && this.linked;
    const renewable = reason === 'expired' && !gone && !this.renewFailed && this.renewableNow;
    let notice = this.notice;
    const previous = notice?.querySelector<InsigniaBuyer>('insignia-buyer');
    let buyer = previous;
    // With nothing to review, the entry is the way to change a customized item.
    const label = (!needsReview && this.getAttribute('edit-label')) || this.getAttribute('review-label');
    const moved = !!previous && previous.getAttribute('product-id') !== productId;
    // An open Designer may be changing this very cart: its entry is replaced once the buyer leaves it.
    this.entryOutdated = moved && previous.inUse;
    if (!buyer || (moved && !this.entryOutdated)) {
      // Light DOM keeps the theme's own button styling on the trigger.
      buyer = this.createBuyer(productId);
      buyer.addEventListener('insignia-designer-left', () => {
        if (this.entryOutdated) this.load();
      });
      if (label) {
        const button = document.createElement('button');
        button.slot = 'trigger';
        button.textContent = label;
        buyer.append(button);
      }
    }
    if (!notice) {
      // A tag name of its own: Horizon re-renders match children by tag name, and would turn a <div> placed next to its
      // checkout group into that group, which clearNotice() then removes together with the Check out button.
      notice = document.createElement('insignia-cart-review');
      notice.className = 'insignia-cart-review';
      notice.setAttribute('role', 'status');
      notice.append(document.createElement('p'));
      this.notice = notice;
    }
    // The trigger's own text only: it also holds a spinner while the Designer opens.
    const caption = buyer.querySelector('button[slot="trigger"]')?.firstChild;
    if (caption && label && caption.nodeValue !== label) caption.nodeValue = label;
    if (!notice.isConnected) this.placeNotice(notice);
    const text = notice.querySelector('p');
    if (text) {
      const message = !needsReview
        ? (this.removed ?? '')
        : gone
          ? this.removeFailed
            ? (this.getAttribute('remove-failed-message') ?? 'Your cart couldn’t be updated. Try again.')
            : this.goneMessage(gone)
          : reason === 'context' && unsupported
            ? (this.getAttribute('unsupported-message') ??
              'Customization isn’t available for your country or currency. Switch back to order your customized items.')
            : reason === 'context'
              ? (this.getAttribute('context-message') ??
                'Prices may have changed for your country or currency. Review customized items to update them.')
              : renewable
                ? (this.getAttribute('expired-message') ??
                  'Your customization prices expired and are not applied. Renew them before checkout.')
                : reason === 'expired'
                  ? (this.getAttribute('renew-failed-message') ??
                    'Prices could not be renewed. Review your customized items before checkout.')
                  : (this.getAttribute('review-message') ??
                    'Customization prices are not applied right now. Review your customized items before checkout.');
      // The same words again would be read out again.
      if (text.textContent !== message) text.textContent = message;
      text.hidden = !message;
      text.style.margin = told || gone ? '0' : '0 0 0.75rem';
      text.style.flex = gone ? '1 1 12rem' : '';
    }
    notice.toggleAttribute('data-needs-review', needsReview);
    notice.toggleAttribute('data-gone', gone > 0);
    this.styleNotice(notice);
    let action = notice.querySelector<HTMLButtonElement>(':scope > button.insignia-cart-renew');
    const offered = renewable || gone > 0;
    if (offered && !action) {
      action = document.createElement('button');
      action.type = 'button';
      notice.querySelector('p')?.after(action);
    }
    if (action) {
      action.className = `${gone ? '' : 'button '}insignia-cart-renew`;
      Object.assign(action.style, {
        // Beside "Review customized items" the two buttons wrap onto two rows in a narrow cart.
        marginInlineEnd: gone ? '' : '0.5rem',
        marginBlockEnd: gone ? '' : '0.5rem',
        padding: gone ? '0.5rem 1rem' : '',
        font: gone ? 'inherit' : '',
        color: gone ? 'inherit' : '',
        background: gone ? 'transparent' : '',
        border: gone ? '1px solid currentColor' : '',
        borderRadius: gone ? '0.375rem' : '',
        cursor: gone ? 'pointer' : '',
      });
      action.textContent = gone
        ? (this.getAttribute('remove-label') ?? 'Remove')
        : (this.getAttribute('renew-label') ?? 'Renew prices');
      // Cart custody stays click-only: both start from this buyer gesture.
      action.onclick = () => void this.settle(entry);
      action.hidden = !offered;
      action.disabled = this.renewing;
      action.toggleAttribute('aria-busy', this.renewing);
    }
    // The Designer can do nothing for these items. An open one stays until the buyer leaves it.
    if (gone || unsupported || told) {
      this.entryOutdated = !!previous?.inUse;
      if (!this.entryOutdated) previous?.remove();
    } else if (previous && previous !== buyer) {
      const focused = previous.contains(document.activeElement);
      previous.replaceWith(buyer);
      if (focused) buyer.querySelector<HTMLButtonElement>('button[slot="trigger"]')?.focus();
    } else if (buyer.parentElement !== notice) notice.append(buyer);
  }
  disconnectedCallback() {
    window.removeEventListener('insignia-cart-updated', this.refresh);
    window.removeEventListener('pageshow', this.restored);
    document.removeEventListener('focusin', this.focused);
    this.observer?.disconnect();
    this.mutations?.disconnect();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.abort?.abort();
    this.lines = [];
    this.rows?.clear();
    this.clearNotice();
  }
}
if (!customElements.get('insignia-cart-repair')) customElements.define('insignia-cart-repair', InsigniaCartRepair);

export class InsigniaThemeIntegration extends HTMLElement {
  private dispose?: () => void;
  connectedCallback() {
    this.dispose?.();
    this.dispose = connectThemeIntegration(this);
  }
  disconnectedCallback() {
    this.dispose?.();
    this.dispose = undefined;
  }
}
if (!customElements.get('insignia-theme-integration'))
  customElements.define('insignia-theme-integration', InsigniaThemeIntegration);

// A page reloaded, or opened again, on the history entry an open Designer had added (designer/back-entry.ts, same key):
// step back to the page's own entry, so the first Back leaves the page. The theme need not hear about it. The page was
// rendered for this entry's URL, which can be newer than that of its own entry.
if ((history.state as { insigniaDesigner?: true } | null)?.insigniaDesigner) {
  const { href } = location;
  const back = (event: PopStateEvent) => {
    event.stopImmediatePropagation();
    history.replaceState(history.state, '', href);
  };
  addEventListener('popstate', back, { capture: true, once: true });
  history.back();
}

// "Preview in store" in the merchant's admin opened this page (designer/draft-preview.ts). If the preview can't load, the
// admin hears nothing back and says so.
if (location.hash === '#insignia-preview' && window.opener)
  void import('./designer/draft-preview').then((preview) => preview.receiveDraftPreview()).catch(() => {});
