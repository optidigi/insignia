import { readablePrice } from '../methods/method-workflow-prices.mts';
import type { useAdminLocale } from '../shared/admin-i18n.js';
import type { ConfigView } from '../shared/admin-view.ts';
import { parseDecimalNumber } from '../shared/decimal-input.mts';
import { themeSetupStatus } from '../shared/storefront-setup.ts';
import { getVariantPhotoGroups, resolveVariantPhotoView } from './placement-variant-photos.mts';
import { type PlacementProduct, placementProductSchema, placementSetupIssue } from './placement-workflow-model.mts';

type Translate = ReturnType<typeof useAdminLocale>['t'];

/** How long the store page may take to load and open the draft. */
const openMs = 10_000;
/** Shopify usually answers at once whether Insignia is on in the theme; the preview does not wait longer for it. */
const themeCheckMs = 3000;

export type CustomerPreviewFailure =
  | 'appearance-unavailable'
  | 'assigned-images-required'
  | 'draft-invalid'
  | 'product-name-required'
  | 'view-required'
  | 'product-image-required'
  | 'images-for-placement-views-required'
  | 'areas-outside-image'
  | 'view-name-required'
  | 'priced-placement-required'
  | 'placement-limit-exceeded'
  | 'draft-load-failed'
  | 'preview-open-failed'
  | 'theme-off'
  | 'no-store-page'
  | 'preview-not-started';
export type CustomerPreviewReadiness = { ready: true } | { ready: false; reason: CustomerPreviewFailure };

class CustomerPreviewError extends Error {
  readonly reason: CustomerPreviewFailure;

  constructor(reason: CustomerPreviewFailure) {
    super(reason);
    this.reason = reason;
  }
}

export interface CustomerPreviewOptions {
  appearanceGroupKey?: string;
}

/** Artwork geometry and images only. Variant catalogue data is not a buyer configuration. */
type ArtworkPreviewProduct = Omit<PlacementProduct, 'variantPhotos'>;

function buildArtworkPreviewSnapshot(
  input: PlacementProduct,
  options: CustomerPreviewOptions = {},
): ArtworkPreviewProduct {
  const product = placementProductSchema.parse(structuredClone(input));
  if (
    options.appearanceGroupKey &&
    !getVariantPhotoGroups(product).some((group) => group.key === options.appearanceGroupKey)
  ) {
    throw new CustomerPreviewError('appearance-unavailable');
  }
  const resolved = product.views.map((view) => resolveVariantPhotoView(product, view.id, options.appearanceGroupKey));
  const views = resolved.map(({ view }) => view);
  if (
    product.variantPhotos?.groupingOptionIds.length &&
    views.some((view) => view.placements.length && !view.imageUrl)
  ) {
    // With an appearance chosen, its missing view images are the gap; choosing another appearance would not help.
    throw new CustomerPreviewError(
      options.appearanceGroupKey ? 'images-for-placement-views-required' : 'assigned-images-required',
    );
  }
  if (resolved.some(({ alignmentValid }) => !alignmentValid)) throw new CustomerPreviewError('areas-outside-image');
  // Without an active choice, these are the explicitly configured shared view images.
  // Never select a variant assignment by its ordering, title or image shape.
  return { id: product.id, title: product.title, images: product.images, views, methods: product.methods };
}

function placementReadyForCustomerPreview(
  product: PlacementProduct,
  placement: PlacementProduct['views'][number]['placements'][number],
): boolean {
  if (placementSetupIssue(product, placement, readablePrice)) return false;
  const hasNamedPricedMethod = product.methods.some((method) => {
    if (!placement.methodIds.includes(method.id) || !method.name.trim()) return false;
    return method.pricing === 'fixed'
      ? readablePrice(method.amount)
      : placement.sizes.some((size) => readablePrice(size.prices[method.id] ?? ''));
  });
  if (!hasNamedPricedMethod) return false;
  const factors = placement.sizes.map((size) =>
    [size.widthPercent, size.heightPercent ?? size.widthPercent].map((text) => parseDecimalNumber(text) ?? Number.NaN),
  );
  const names = placement.sizes.map((size) => size.name.trim().toLowerCase());
  return (
    placement.sizes.every((size) => size.name.trim().length > 0) &&
    new Set(names).size === names.length &&
    factors.flat().every((value) => value > 0 && value <= 100) &&
    new Set(factors.map(String)).size === factors.length
  );
}

/** The placements the preview shows, of all placements. It leaves out what is not finished. */
function shownPlacements({ views, ...product }: ArtworkPreviewProduct): { shown: number; total: number } {
  const all = views.flatMap((view) => view.placements.map((placement) => ({ view, placement })));
  return {
    shown: all.filter(
      ({ view, placement }) => view.imageUrl && placementReadyForCustomerPreview({ ...product, views }, placement),
    ).length,
    total: all.length,
  };
}

export function customerPreviewReadiness(
  input: PlacementProduct,
  options: CustomerPreviewOptions = {},
): CustomerPreviewReadiness {
  let product: ArtworkPreviewProduct;
  try {
    product = buildArtworkPreviewSnapshot(input, options);
  } catch (error) {
    return { ready: false, reason: error instanceof CustomerPreviewError ? error.reason : 'draft-invalid' };
  }
  if (!product.title.trim()) return { ready: false, reason: 'product-name-required' };
  if (!product.views.length) return { ready: false, reason: 'view-required' };
  if (!product.views.some((view) => view.imageUrl)) {
    return { ready: false, reason: 'product-image-required' };
  }
  if (product.views.some((view) => view.placements.length > 0 && !view.imageUrl)) {
    return { ready: false, reason: 'images-for-placement-views-required' };
  }
  if (product.views.some((view) => view.imageUrl && !view.name.trim())) {
    return { ready: false, reason: 'view-name-required' };
  }
  const { shown } = shownPlacements(product);
  if (shown === 0) {
    return {
      ready: false,
      reason: 'priced-placement-required',
    };
  }
  if (shown > 100) {
    return { ready: false, reason: 'placement-limit-exceeded' };
  }
  return { ready: true };
}

/** Prices stay in the admin: the preview only needs to know which sizes have one. */
const priced = (value: string) => (readablePrice(value) ? '0' : '');

/** A size as a number the store page reads the same way, or empty when the admin can't read it either. */
const factor = (value: string) => String(parseDecimalNumber(value) ?? '');

/**
 * What the store page needs to show the draft, field by field: the storefront refuses anything else, so a field added
 * to the setup later is never sent by accident.
 */
function draftMessage(draft: StorePreviewDraft, t: Translate, options: CustomerPreviewOptions) {
  const product = buildArtworkPreviewSnapshot(draft.product, options);
  const { id, title, views, methods } = product;
  const { shown, total } = shownPlacements(product);
  const urls = new Set(views.map((view) => view.imageUrl).filter(Boolean));
  return {
    type: 'insignia:draft-preview:data',
    // What the preview says about itself in the store.
    notice:
      shown < total
        ? t('editor:placementWorkflowPreview.customerPreview.noticeWithPlacements', {
            shown: String(shown),
            total: String(total),
          })
        : t('editor:placementWorkflowPreview.customerPreview.notice'),
    product: {
      id,
      title,
      views: views.map(({ id, name, imageUrl, imageWidth, imageHeight, calibration, placements }) => ({
        id,
        name,
        imageUrl,
        imageWidth,
        imageHeight,
        ...(calibration
          ? {
              calibration: {
                imageUrl: calibration.imageUrl,
                imageWidth: calibration.imageWidth,
                imageHeight: calibration.imageHeight,
                a: { x: calibration.a.x, y: calibration.a.y },
                b: { x: calibration.b.x, y: calibration.b.y },
                distanceCm: calibration.distanceCm,
              },
            }
          : {}),
        placements: placements.map((placement) => ({
          id: placement.id,
          name: placement.name,
          rect: placement.rect,
          widthCm: placement.widthCm,
          heightCm: placement.heightCm,
          methodIds: placement.methodIds,
          logoLaterAllowed: placement.logoLaterAllowed,
          ...(placement.customPlacementAllowed === undefined
            ? {}
            : { customPlacementAllowed: placement.customPlacementAllowed }),
          ...(placement.customPlacementAllowed && placement.movementRect
            ? { movementRect: placement.movementRect }
            : {}),
          sizes: placement.sizes.map((size) => ({
            id: size.id,
            name: size.name,
            widthPercent: factor(size.widthPercent),
            ...(size.heightPercent === undefined ? {} : { heightPercent: factor(size.heightPercent) }),
            prices: Object.fromEntries(Object.entries(size.prices).map(([method, value]) => [method, priced(value)])),
          })),
        })),
      })),
      methods: methods.map(({ id, name, explanation, pricing, amount }) => ({
        id,
        name,
        ...(explanation ? { explanation } : {}),
        pricing,
        amount: priced(amount),
      })),
    },
    photos: [...urls].flatMap((url) => {
      const file = draft.photo(url);
      return file ? [{ url, file }] : [];
    }),
  };
}

export interface StorePreviewDraft {
  product: PlacementProduct;
  /** Shoppers have exactly this setup, so the product's page itself is the preview. */
  live: boolean;
  /** The bytes behind an uploaded photo's URL. The store can't read that URL, so it gets the file. */
  photo(url: string): Blob | undefined;
}

/** Whether the published theme is known to have Insignia switched off. An unanswered check does not hold the preview. */
async function insigniaOffInTheme(): Promise<boolean> {
  const { app } = (window as unknown as { shopify?: { app?: { extensions?: () => Promise<unknown> } } }).shopify ?? {};
  const answer = await Promise.race([
    app?.extensions?.().catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, themeCheckMs)),
  ]);
  return themeSetupStatus(answer) === 'available';
}

/** Ends what the previous press still waits for: one preview at a time, so an older one never speaks for a newer. */
let endPrevious = () => {};

/** A blocked tab is null, already closed or, in some app browsers, an error. */
function openTab(): Window {
  let tab: Window | null = null;
  try {
    tab = window.open('about:blank', '_blank');
  } catch {}
  if (!tab || tab.closed) throw new CustomerPreviewError('preview-open-failed');
  return tab;
}

/**
 * "Preview in store": the product's own page, in a new tab. A setup shoppers already have opens as it is. Any other
 * draft goes from this tab to that one, which opens the Designer with it (apps/storefront/src/designer/draft-preview.ts);
 * it passes no server and no address. Call it in the click itself, or the browser blocks the tab.
 */
export function previewInStore(input: {
  /** The draft, or how to make it from the stored setup. `page`: shoppers can open this product's page. */
  draft: StorePreviewDraft | ((view: ConfigView, page: boolean) => Promise<StorePreviewDraft>);
  /** Reads the product as it is now, with the address of its page. */
  read(): Promise<ConfigView>;
  t: Translate;
  onError(reason: CustomerPreviewFailure): void;
  options?: CustomerPreviewOptions;
}): void {
  const { options = {}, onError } = input;
  const check = (draft: StorePreviewDraft) => {
    const readiness = customerPreviewReadiness(draft.product, options);
    if (!readiness.ready) throw new CustomerPreviewError(readiness.reason);
  };
  const reasonOf = (error: unknown) => (error instanceof CustomerPreviewError ? error.reason : 'draft-load-failed');
  let tab: Window;
  try {
    if (typeof input.draft !== 'function' && !input.draft.live) check(input.draft);
    tab = openTab();
  } catch (error) {
    onError(reasonOf(error));
    return;
  }
  endPrevious();
  let ended = false;
  endPrevious = () => {
    ended = true;
  };
  void (async () => {
    const [view, off] = await Promise.all([input.read(), insigniaOffInTheme()]);
    if (off) throw new CustomerPreviewError('theme-off');
    const { status, onlineStoreUrl, onlineStorePreviewUrl } = view.product;
    // Shoppers can't open the page of a draft or archived product, whatever address Shopify still gives.
    const page = ['ACTIVE', 'UNLISTED'].includes(status) ? onlineStoreUrl : null;
    const published = !!page && !!view.config?.publication.activeRevisionId;
    const draft = typeof input.draft === 'function' ? await input.draft(view, published) : input.draft;
    if (ended) return tab.close();
    if (draft.live && published) {
      // The store never gets a handle on the admin.
      tab.opener = null;
      tab.location.replace(page);
      return;
    }
    check(draft);
    const address = page ?? onlineStorePreviewUrl;
    if (!address) throw new CustomerPreviewError('no-store-page');
    const url = new URL(address);
    url.hash = 'insignia-preview';
    endPrevious = handOver(tab, draftMessage(draft, input.t, options), onError);
    tab.location.replace(url);
  })().catch((error) => {
    tab.close();
    if (!ended) onError(reasonOf(error));
  });
}

/**
 * Gives the draft once to the store page in `tab`, then forgets the tab; the page drops its side of the link too.
 * Returns how to stop waiting for that page.
 */
function handOver(tab: Window, message: object, onError: (reason: CustomerPreviewFailure) => void): () => void {
  let sent = false;
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener('message', receive);
  };
  function receive(event: MessageEvent<unknown>) {
    if (event.source !== tab || !event.origin.startsWith('https://')) return;
    const type = event.data && typeof event.data === 'object' && 'type' in event.data ? event.data.type : undefined;
    if (type === 'insignia:draft-preview:ready' && !sent) {
      sent = true;
      tab.postMessage(message, event.origin);
    } else if (type === 'insignia:draft-preview:opened') done();
  }
  const timer = setTimeout(() => {
    done();
    // The tab stays: it may show the store's password page. A merchant who closed it needs no notice.
    if (!tab.closed) onError('preview-not-started');
  }, openMs);
  window.addEventListener('message', receive);
  return done;
}
