import type { MerchantCustomerWordingView } from '@insignia/contracts';
import { parseLanguagePreference } from '@insignia/ui-localization/core';
import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import type { ProductConfig } from '../../../../frontend/designer/src/config';
import type { Artwork, Design, Print, ProductPageSelection } from '../../../../frontend/designer/src/model';
import { portFailure } from '../../../../frontend/designer/src/port-failure';
import type { DesignerQuoteReview } from '../../../../frontend/designer/src/quote-review';
import {
  type CartReceipt,
  type CartRequest,
  type DesignerPorts,
  matchesCartReceipt,
  type UploadRequest,
} from '../../../../frontend/designer/src/runtime';
import { createDesignerModal, designerLocale } from './modal';
import type { RemovedItem } from './removed-items';
import type { RepairAction } from './repair';
import { designerUsage } from './usage';

/**
 * How long a loaded Designer may take to acknowledge a host close request before the host closes it
 * itself (#368). The trade-off: a force-close discards the frame and with it any unsaved design, so a
 * healthy frame on a low-end phone (decoding an image, finishing an upload) must not hit it; a frame
 * whose script stopped keeps the buyer waiting this long before the dialog closes.
 */
const CLOSE_ACKNOWLEDGEMENT_DEADLINE_MS = 3000;

const escapeAttribute = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
function designerAssets() {
  const base = new URL(import.meta.url);
  base.pathname = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
  base.search = '';
  base.hash = '';
  return {
    entry: new URL('insignia-designer-frame.js', base),
    css: new URL('insignia-designer.css', base),
    // The Inter Latin face (every Designer UI language), base64. Preloaded here on intent; the frame itself adds it
    // (frame.tsx) and adds insignia-designer-font-other.css (other scripts) once it is first opened.
    fonts: new URL('insignia-designer-font-latin.css', base),
  };
}

/**
 * Fetch immutable frame assets (script, stylesheets) without executing a frame or touching theme focus/styles.
 * The Designer's about:srcdoc document has its own module map and preload cache: it reuses these responses only
 * through the HTTP cache (the extension CDN serves them cacheable for a year).
 */
export function prewarmDesignerAssets(): () => void {
  const assets = designerAssets();
  const links: HTMLLinkElement[] = [];
  for (const [rel, url, as] of [
    ['modulepreload', assets.entry, undefined],
    ['preload', assets.css, 'style'],
    ['preload', assets.fonts, 'style'],
  ] as const) {
    if (
      [...document.head.querySelectorAll<HTMLLinkElement>('link')].some(
        (link) => link.rel === rel && link.href === url.href,
      )
    )
      continue;
    const link = document.createElement('link');
    link.rel = rel;
    link.href = url.href;
    if (as) link.as = as;
    document.head.append(link);
    links.push(link);
  }
  return () => {
    for (const link of links) link.remove();
  };
}

/** Run the selected CSS and event handlers in their own document, never in the Shopify theme. */
// Whether the buyer last used the keyboard on this page. A keyboard-opened Designer shows where focus
// landed; a pointer-opened one does not reveal its skip link (#412).
let keyboardInput = false;
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', () => (keyboardInput = true), true);
  document.addEventListener('pointerdown', () => (keyboardInput = false), true);
}

export function createDesignerFrame(input: {
  modal?: ReturnType<typeof createDesignerModal>;
  /** What the product page has selected at the moment the Designer opens; a fresh design starts with it (#499). */
  productPageSelection?(): ProductPageSelection | undefined;
  config?: ProductConfig;
  initiallyHidden?: boolean;
  title?: string;
  /** The merchant's draft, shown without anything to order; the text says so. */
  previewNotice?: string;
  wording?: MerchantCustomerWordingView;
  ports?: DesignerPorts;
  locale?: string;
  requiresCartReview?: boolean;
  initialDesign?: Design;
  initialBaseline?: Design;
  initialPrints?: Print[];
  initialArtworks?: Artwork[];
  /** All designs of the cart this design was opened from. */
  cartDesigns?: Pick<DesignerQuoteReview, 'currentGroupId' | 'groups'>;
  /** An unfinished design from an earlier page load, offered behind "Continue your design?" (#347). */
  resumeDraft?: Design;
  /** The earlier unfinished design could not be restored and was discarded: the clean Designer says so. */
  draftUnavailable?: boolean;
  /** The product no longer offers all of the cart's design: the Designer opens with what is left, and says so. */
  productChanged?: boolean;
  /** The buyer chose Start new over the offered design. */
  onDiscardDrafts?(): void;
  onRepair?: (action: RepairAction) => Promise<RemovedItem[] | undefined>;
  onClose(): void;
  onPreviewFailure?(url: string): void;
  onInitializationRetry?(): Promise<void> | void;
  onAppliedClose?(): void;
  onSelectGroup?: (id: string) => void;
}) {
  const channel = crypto.randomUUID();
  // Baseline document language (e.g. a repair-only frame); a mounted Designer then mirrors its active language.
  const locale = designerLocale(input.locale);
  const language = createCustomerTranslator(locale, { wordingOverlay: input.wording?.overlays[locale] ?? null });
  const productName = input.config?.productName ?? input.title;
  const frame = document.createElement('iframe');
  // The frame's own document is announced by the same title (axe document-title); a mounted Designer keeps it in step.
  frame.title = productName
    ? language.t('customer:chrome.designerTitle', { productName })
    : language.t('customer:chrome.designerTitleGeneric');
  frame.name = channel;
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  frame.referrerPolicy = 'origin';
  frame.style.cssText =
    'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483000;background:transparent;';
  const { entry, css, fonts } = designerAssets();
  // The frame's bounded font fetch can reuse the response started beside its main stylesheet.
  frame.srcdoc = `<!doctype html><html lang="${escapeAttribute(language.lang)}" dir="${escapeAttribute(language.dir)}"><head><meta charset="utf-8"><title>${escapeAttribute(frame.title)}</title><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="origin"><link rel="preload" as="fetch" crossorigin href="${escapeAttribute(fonts.href)}"><link rel="stylesheet" href="${escapeAttribute(css.href)}"></head><body><script type="module" src="${escapeAttribute(entry.href)}"></script></body></html>`;
  const controllers = new Map<string, AbortController>();
  let committing: AbortController | undefined;
  let pendingLine: Design | undefined;
  let pendingRepair: Pick<CartRequest, 'requestId' | 'signal'> | undefined;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let ready = false;
  let step = 0;
  let lowResolution = false;
  let shownBefore = false;
  // The cart line a (re)initialized frame compares against; a native cart edit can move it (#341).
  let baseline = input.initialBaseline;
  let initialized = false;
  let initializedMessage = false;
  let documentLoaded = false;
  let titleObserver: MutationObserver | undefined;
  let failed = false;
  let destroyed = false;
  // A loaded Designer acknowledges each close request at once. A frame whose script stopped
  // after loading never does; the host then closes it itself so the buyer is not trapped (#368).
  let closeRequest: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  function settleCloseRequest() {
    if (closeRequest) clearTimeout(closeRequest.timer);
    closeRequest = undefined;
  }
  const cancel = () => {
    if (!initialized) {
      close();
      return;
    }
    // The Designer answers with its own decision dialog; keyboard focus belongs there.
    frame.focus();
    settleCloseRequest();
    const id = crypto.randomUUID();
    closeRequest = {
      id,
      timer: setTimeout(() => {
        if (closeRequest?.id !== id || destroyed) return;
        closeRequest = undefined;
        close();
        // Discarding the frame also fences any late acknowledgement or close from it.
        destroy();
      }, CLOSE_ACKNOWLEDGEMENT_DEADLINE_MS),
    };
    send('insignia:designer:request-close', { id });
  };
  const modal =
    input.modal ??
    createDesignerModal({
      initiallyHidden: input.initiallyHidden,
      wording: input.wording,
      locale: input.locale,
      title: productName ?? frame.title,
      onCancel: cancel,
      ...(input.onInitializationRetry
        ? {
            onRetry: () => {
              destroy();
              void input.onInitializationRetry?.();
            },
          }
        : {}),
    });
  modal.setCancelHandler(cancel);
  // The loading view's heading names the product; the frame is announced as customizing it.
  modal.setTitle(productName ?? frame.title);
  frame.style.visibility = 'hidden';
  modal.dialog.append(frame);
  const initializationTimer = setTimeout(() => {
    if (!initialized && !destroyed) {
      failed = true;
      modal.failed();
    }
  }, 10000);
  function reportShown() {
    designerUsage.shown(step, {
      language: parseLanguagePreference(designerLocale(input.locale).split('-')[0]) ?? undefined,
      // A saved design is offered only when this Designer first shows.
      from: input.requiresCartReview ? 'cart' : input.resumeDraft && !shownBefore ? 'saved_design' : undefined,
      lowResolution,
    });
    shownBefore = true;
  }
  function finishInitialization() {
    if (!initializedMessage || !documentLoaded || initialized || failed || destroyed) return;
    const frameDocument = frame.contentDocument;
    const styles = frameDocument?.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
    const root = frameDocument?.documentElement;
    const styled = root && frame.contentWindow?.getComputedStyle(root).getPropertyValue('--primary').trim();
    if (!styles?.sheet || !styled) {
      failed = true;
      clearTimeout(initializationTimer);
      modal.failed();
      return;
    }
    initialized = true;
    clearTimeout(initializationTimer);
    const titleElement = frameDocument?.head.querySelector('title');
    if (frameDocument && titleElement) {
      // Reuse the same-origin document's localized title, including the buyer's current wording.
      const syncTitle = () => {
        const title = frameDocument.title;
        if (title && frame.title !== title) frame.title = title;
      };
      titleObserver = new MutationObserver(syncTitle);
      titleObserver.observe(titleElement, { childList: true });
      syncTitle();
    }
    modal.loaded();
    frame.style.visibility = 'visible';
    // The shown Designer takes focus: the frame element first, then a control inside it.
    if (!frame.hidden && modal.dialog.open) {
      frame.focus();
      send('insignia:designer:open', openMessage());
      reportShown();
    }
  }
  frame.addEventListener('load', () => {
    if (frame.contentDocument?.URL !== 'about:srcdoc') return;
    documentLoaded = true;
    finishInitialization();
  });
  let applied: CartRequest | undefined;
  let completion: CartReceipt | undefined;
  function openMessage() {
    let selection: ProductPageSelection | undefined;
    try {
      selection = input.productPageSelection?.();
    } catch {
      /* A theme without a readable product form gives no hint. */
    }
    return { keyboard: keyboardInput, ...(selection ? { selection } : {}) };
  }
  function send(type: string, data: Record<string, unknown> = {}) {
    frame.contentWindow?.postMessage({ type, channel, ...data }, window.location.origin);
  }
  function close(receipt?: unknown) {
    settleCloseRequest();
    const appliedClose =
      applied !== undefined && matchesCartReceipt(receipt, applied) && receipt.authority === 'shopify';
    if (appliedClose) {
      if (completion?.requestId === receipt.requestId) return;
      completion = receipt;
      input.onAppliedClose?.();
      return;
    }
    frame.hidden = true;
    modal.hide();
    focused?.focus();
    input.onClose();
  }
  async function message(event: MessageEvent) {
    if (
      event.source !== frame.contentWindow ||
      event.origin !== window.location.origin ||
      event.data?.channel !== channel
    )
      return;
    const data = event.data;
    if (data.type === 'insignia:designer:preview-failed' && typeof data.url === 'string') {
      input.onPreviewFailure?.(data.url);
      return;
    }
    if (data.type === 'insignia:designer:initialized' && !failed) {
      initializedMessage = true;
      finishInitialization();
      return;
    }
    if (data.type === 'insignia:designer:step' && typeof data.step === 'number') {
      step = data.step;
      if (!frame.hidden) designerUsage.reached(step);
      return;
    }
    if (data.type === 'insignia:designer:low-resolution') {
      lowResolution = data.noted === true;
      if (lowResolution && !frame.hidden) designerUsage.used('low_resolution');
      return;
    }
    if (data.type === 'insignia:designer:failure' && typeof data.code === 'string') {
      designerUsage.failed(data.code);
      return;
    }
    if (data.type === 'insignia:designer:crashed') {
      designerUsage.crashed(data.error);
      return;
    }
    if (data.type === 'insignia:designer:close-acknowledged') {
      if (typeof data.id === 'string' && data.id === closeRequest?.id) settleCloseRequest();
      return;
    }
    if (data.type === 'insignia:designer:ready') {
      ready = true;
      send('insignia:designer:init', {
        initial: {
          config: input.config,
          previewNotice: input.previewNotice,
          wording: input.wording,
          locale: input.locale,
          requiresCartReview: input.requiresCartReview,
          initialDesign: input.initialDesign,
          initialBaseline: baseline,
          initialPrints: input.initialPrints,
          initialArtworks: input.initialArtworks,
          cartDesigns: input.cartDesigns,
          resumeDraft: input.resumeDraft,
          draftUnavailable: input.draftUnavailable,
          productChanged: input.productChanged,
        },
      });
      return;
    }
    if (
      data.type === 'insignia:designer:repair-action' &&
      typeof data.id === 'string' &&
      ['remove-all', 'confirm', 'retry'].includes(data.action)
    ) {
      try {
        if (!input.onRepair) throw new Error('Repair unavailable');
        const value = await input.onRepair(data.action);
        send('insignia:designer:repair-result', { id: data.id, ok: true, value });
      } catch (error) {
        // The same validated, whitelisted failure as a Designer port call (#371).
        send('insignia:designer:repair-result', { id: data.id, ok: false, failure: portFailure(error) });
      }
      return;
    }
    if (data.type === 'insignia:designer:navigate-cart') {
      if (completion && applied && matchesCartReceipt(data.receipt, applied) && data.receipt.authority === 'shopify')
        input.onAppliedClose?.();
      return;
    }
    if (data.type === 'insignia:designer:completed') {
      close(data.receipt);
      return;
    }
    if (data.type === 'insignia:designer:closed') {
      close(data.receipt);
      return;
    }
    if (data.type === 'insignia:designer:select-group' && typeof data.id === 'string') {
      input.onSelectGroup?.(data.id);
      return;
    }
    if (data.type === 'insignia:designer:draft' && data.design && typeof data.design === 'object') {
      input.ports?.draft?.changed(data.design, typeof data.configId === 'string' ? data.configId : undefined);
      return;
    }
    if (data.type === 'insignia:designer:draft-reverted' && typeof data.id === 'string') {
      input.ports?.draft?.reverted(data.id);
      return;
    }
    if (data.type === 'insignia:designer:discard-drafts') {
      designerUsage.used('started_new');
      input.onDiscardDrafts?.();
      return;
    }
    if (data.type === 'insignia:designer:abort' && typeof data.id === 'string') {
      controllers.get(data.id)?.abort();
      return;
    }
    if (data.type !== 'insignia:designer:request' || typeof data.id !== 'string' || controllers.has(data.id)) return;
    const controller = new AbortController();
    controllers.set(data.id, controller);
    try {
      let value: unknown;
      if (data.action === 'upload' && data.file instanceof File && input.ports)
        value = await input.ports.artwork.upload(data.file, {
          ...data.request,
          signal: controller.signal,
          onProgress(phase) {
            if (!controller.signal.aborted && ['uploading', 'processing'].includes(phase))
              send('insignia:designer:progress', { id: data.id, phase });
          },
        } as UploadRequest);
      else if (data.action === 'renew' && data.artwork && input.ports?.artwork.renew)
        value = await input.ports.artwork.renew(data.artwork, { ...data.request, signal: controller.signal });
      else if (data.action === 'prepare' && input.ports?.review)
        value = await input.ports.review.prepare({ ...data.request, signal: controller.signal } as CartRequest);
      else if (data.action === 'commit' && input.ports) {
        committing = controller;
        designerUsage.writing();
        value = await input.ports.cart.commit({
          ...data.request,
          signal: controller.signal,
          onMutating() {
            if (!controller.signal.aborted) send('insignia:designer:mutating', { id: data.id });
          },
          onPreparing() {
            if (!controller.signal.aborted) send('insignia:designer:preparing', { id: data.id });
          },
        } as CartRequest);
      } else if (data.action === 'other-lines' && input.ports?.cart.otherLines)
        value = await input.ports.cart.otherLines({ ...data.request, signal: controller.signal });
      else throw new Error('Unsupported designer operation');
      if (data.action === 'commit' && matchesCartReceipt(value, data.request)) {
        // Counting never turns what is in the cart into an error.
        const prints: Print[] = data.request.design.prints ?? [];
        if (prints.length > 1) designerUsage.used('several_placements');
        if (prints.some(({ artworkId }) => artworkId === 'later')) designerUsage.used('artwork_later');
        designerUsage.written(true);
      }
      if (!controller.signal.aborted) {
        if (data.action === 'commit' && matchesCartReceipt(value, data.request) && value.authority === 'shopify')
          applied = data.request;
        send('insignia:designer:result', { id: data.id, ok: true, value });
      }
    } catch (error) {
      // One validated, whitelisted failure crosses the frame (#337); the frame validates it again.
      if (!controller.signal.aborted)
        send('insignia:designer:result', { id: data.id, ok: false, failure: portFailure(error) });
    } finally {
      controllers.delete(data.id);
      if (data.action === 'commit') designerUsage.written(false);
      if (data.action === 'commit' && committing === controller) {
        committing = undefined;
        if (pendingRepair && !controller.signal.aborted && !pendingRepair.signal.aborted)
          send('insignia:designer:repair', { repair: true, requestId: pendingRepair.requestId });
        pendingRepair = undefined;
        if (pendingLine) send('insignia:designer:cart-line', { design: pendingLine });
        pendingLine = undefined;
      }
    }
  }
  window.addEventListener('message', message);
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(initializationTimer);
    settleCloseRequest();
    titleObserver?.disconnect();
    for (const controller of controllers.values()) controller.abort();
    window.removeEventListener('message', message);
    frame.remove();
    modal.destroy();
  }
  return {
    frame,
    get initialized() {
      return initialized && !failed && !destroyed;
    },
    close,
    hide() {
      settleCloseRequest();
      frame.hidden = true;
      send('insignia:designer:suspend');
      modal.hide();
    },
    /** An earlier cart write is unknown: `request` can't go on until the shopper confirms a removal. */
    repair(request: CartRequest) {
      if (request.signal.aborted) return;
      if (committing) pendingRepair = request;
      else send('insignia:designer:repair', { repair: true, requestId: request.requestId });
    },
    repaired() {
      send('insignia:designer:repair', { repair: false });
    },
    /** This design's cart line changed outside the Designer: it becomes the unchanged state (#341). */
    cartLine(design: Design) {
      baseline = design;
      // A commit under way still answers for the design it was asked for.
      if (committing) pendingLine = design;
      else send('insignia:designer:cart-line', { design });
    },
    /** The cart's designs changed outside the Designer. */
    cartDesigns(designs: NonNullable<typeof input.cartDesigns>) {
      send('insignia:designer:cart-designs', { designs });
    },
    open() {
      if (destroyed || failed) return false;
      frame.hidden = false;
      modal.show();
      if (ready) send('insignia:designer:open', openMessage());
      if (initialized) {
        frame.focus();
        reportShown();
      }
      return true;
    },
    prices(config: ProductConfig, wording?: MerchantCustomerWordingView, request?: CartRequest) {
      if (request?.signal.aborted) return;
      send('insignia:designer:prices', { config, wording, requestId: request?.requestId });
    },
    previews(colors: ProductConfig['colors']) {
      send('insignia:designer:previews', { colors });
    },
    review(quote: DesignerQuoteReview, request?: CartRequest) {
      if (request?.signal.aborted) return;
      send('insignia:designer:quote', {
        quote: { ...quote, intentId: request?.idempotencyKey },
        requestId: request?.requestId,
      });
    },
    destroy,
  };
}
