import type { STORE_PREVIEW_FAILURES } from '@insignia/contracts';
import { readablePrice } from '../methods/method-workflow-prices.mts';
import type { useAdminLocale } from '../shared/admin-i18n.js';
import type { ConfigView } from '../shared/admin-view.ts';
import { parseDecimalNumber } from '../shared/decimal-input.mts';
import { themeSetupStatus } from '../shared/storefront-setup.ts';
import { reportUsage } from '../shared/usage.ts';
import { getVariantPhotoGroups, resolveVariantPhotoView } from './placement-variant-photos.mts';
import { type PlacementProduct, placementProductSchema, placementSetupIssue } from './placement-workflow-model.mts';

type Translate = ReturnType<typeof useAdminLocale>['t'];

const openMs = 10_000;
/** Shopify usually answers at once whether Insignia is on in the theme; the preview does not wait longer for it. */
const themeCheckMs = 3000;

export type CustomerPreviewFailure = (typeof STORE_PREVIEW_FAILURES)[number];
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
  // Never select a variant assignment by its order, title or image shape.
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

const factor = (value: string) => String(parseDecimalNumber(value) ?? '');

/** The storefront refuses unknown fields, so they are listed one by one. */
function draftMessage(draft: StorePreviewDraft, t: Translate, options: CustomerPreviewOptions) {
  const product = buildArtworkPreviewSnapshot(draft.product, options);
  const { id, title, views, methods } = product;
  const { shown, total } = shownPlacements(product);
  const urls = new Set(views.map((view) => view.imageUrl).filter(Boolean));
  return {
    type: 'insignia:draft-preview:data',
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
  live: boolean;
  /** The store can't read an upload's object URL, so it gets the file. */
  photo(url: string): Blob | undefined;
}

/** An unanswered check does not hold the preview. */
async function insigniaOffInTheme(): Promise<boolean> {
  const { app } = (window as unknown as { shopify?: { app?: { extensions?: () => Promise<unknown> } } }).shopify ?? {};
  const answer = await Promise.race([
    app?.extensions?.().catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, themeCheckMs)),
  ]);
  return themeSetupStatus(answer) === 'available';
}

/** One preview at a time, so an older press never speaks for a newer one. */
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

/** Call it in the click itself, or the browser blocks the tab. The receiving side is
 * apps/storefront/src/designer/draft-preview.ts. */
export function previewInStore(input: {
  draft: StorePreviewDraft | ((view: ConfigView, page: boolean) => Promise<StorePreviewDraft>);
  read(): Promise<ConfigView>;
  t: Translate;
  onError(reason: CustomerPreviewFailure): void;
  options?: CustomerPreviewOptions;
}): void {
  const { options = {} } = input;
  const onError = (reason: CustomerPreviewFailure) => {
    input.onError(reason);
    reportUsage('store_preview_failed', { reason });
  };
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
    // Shoppers can't open a draft or archived product's page, whatever address Shopify gives.
    const page = ['ACTIVE', 'UNLISTED'].includes(status) ? onlineStoreUrl : null;
    const published = !!page && !!view.config?.publication.activeRevisionId;
    const draft = typeof input.draft === 'function' ? await input.draft(view, published) : input.draft;
    if (ended) return tab.close();
    if (draft.live && published) {
      // The store never gets a handle on the admin.
      tab.opener = null;
      // The mark keeps the merchant out of the shoppers' numbers; without an opener the page is the ordinary one.
      const own = new URL(page);
      own.hash = 'insignia-preview';
      tab.location.replace(own);
      reportUsage('store_preview_opened', { draft: false });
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

/** Gives the draft once; both sides then drop the link. */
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
    } else if (type === 'insignia:draft-preview:opened') {
      done();
      reportUsage('store_preview_opened', { draft: true });
    }
  }
  const timer = setTimeout(() => {
    done();
    // The tab may show the store's password page, so it stays; a closed one needs no notice.
    if (!tab.closed) onError('preview-not-started');
  }, openMs);
  window.addEventListener('message', receive);
  return done;
}
