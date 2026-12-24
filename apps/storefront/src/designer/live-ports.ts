import {
  BUYER_CART_CAPACITY,
  BUYER_CART_ITEMS_QUERY,
  type BuyerCartItems,
  buyerCartCapacityExceeded,
  currencyExponent,
} from '@insignia/contracts';
import type { Design } from '../../../../frontend/designer/src/model';
import type { DesignerQuoteReview } from '../../../../frontend/designer/src/quote-review';
import type { CartReceipt, CartRequest, DesignerPorts } from '../../../../frontend/designer/src/runtime';
import { isDefaultVariant } from '../../../../frontend/designer/src/shopify-variant-matrix';
import { createArtworkUpload, rasterPixels } from '../../../web/src/islands/artwork-upload';
import {
  type AcceptedCart,
  advisoryFingerprint,
  type BuyerConfig,
  cartJournal,
  createBuyerApi,
  type DesiredGroup,
  type QuoteProposal,
} from '../buyer';
import { readBuyerSession, sharedBuyerStorage } from '../buyer-session';
import { type CartSnapshot, createAjaxCartAdapter } from '../cart';
import { labelledBuckets } from '../cart-label';
import { LINE } from '../cart-line';
import { createSelectedDesignCustody } from './design-custody';
import { createDraftAutosave } from './draft-autosave';
import { desiredGroupKey } from './group-key';
import { buildBuyerDesigner } from './published';
import { removedProducts } from './removed-items.ts';
import type { RepairState } from './repair-state';

const ARTWORK_RESTORE_CONCURRENCY = 4;
/** Whether the product still offers every choice of a design. */
const offersDesign = (config: BuyerConfig, { design }: DesiredGroup) =>
  config.ready &&
  design.placements.every((choice) => {
    const placement = config.placements.find(({ id }) => id === choice.placementId);
    return (
      !!placement?.allowedMethodIds.includes(choice.methodId) &&
      placement.allowedStepIds.includes(choice.stepId) &&
      (choice.artwork.kind !== 'deferred' || placement.logoLaterAllowed)
    );
  }) &&
  design.options.length === config.options.length &&
  design.options.every((choice) =>
    config.options.some(
      ({ id, values }) => id === choice.optionId && values.some((value) => value.id === choice.valueId),
    ),
  );
/** A review row's name only when the product has a real title; the Designer words the fallback itself (#424). */
const labelled = (label: string | undefined) => (label ? { label } : {});
type Prepared = {
  signature: string;
  proposal: QuoteProposal;
  groups: DesiredGroup[];
  baseline: CartSnapshot;
  group: DesiredGroup;
  /** What leaves the cart with this design. */
  leaving: { quantity: number; title?: string }[];
  /** This design's own cart line had changed meanwhile. */
  followed: boolean;
};
const signature = (request: CartRequest) =>
  JSON.stringify([request.design, request.artworks.map((artwork) => artwork.id)]);
const bareVariantId = (id: string) => id.replace(/^gid:\/\/shopify\/ProductVariant\//, '');
/** The product's own answer that it can't be customized for this buyer now. Anything else may pass on another try. */
const notCustomizable = (error: unknown) =>
  ['NOT_FOUND', 'PRODUCT_UNAVAILABLE', 'ENTITLEMENT_DENIED', 'COMPANY_BUYER'].includes(
    String((error as { code?: unknown } | null)?.code),
  );
const quantityOf = ({ variants }: Pick<DesiredGroup, 'variants'>) =>
  variants.reduce((total, { quantity }) => total + quantity, 0);
/** Whether a chosen variant is listed but not for sale in `config`. */
const hasSoldOutVariant = (group: DesiredGroup, config: BuyerConfig) =>
  group.variants.some((chosen) =>
    config.variants.some(
      (variant) => !variant.available && bareVariantId(variant.id) === bareVariantId(chosen.variantId),
    ),
  );
const capacityError = (cartLines = false) =>
  Object.assign(new Error('Cart customization limit reached'), {
    code: 'CAPACITY_EXCEEDED',
    ...(cartLines ? { cartLines } : {}),
  });
/** Retained and edited groups share one signed set. The Designer names the limit for this code, as for the 422 (#335). */
function assertCartCapacity(groups: readonly DesiredGroup[], ordinaryLineCount: number) {
  const exceeded = buyerCartCapacityExceeded(groups, ordinaryLineCount);
  if (exceeded) throw capacityError(exceeded === 'CART_LINES');
}
/** The cart and what the server said about it. No answer throws: it never counts as an item that can't stay. */
export type CartObservation = {
  cart: CartSnapshot;
  /** This session's designs in the cart, to open and edit, also those that can't stay as they are. */
  groups: DesiredGroup[];
  labels: Record<string, string>;
  /** Per customized line. A server from before this question has none: all its lines can stay, or it refuses. */
  items?: BuyerCartItems['items'];
};
export function createLiveDesignerPorts(input: {
  source: BuyerConfig;
  productId: string;
  proxyBase: string;
  cartRoot: string;
  country: string;
  marketId: string;
  companyLocationId?: string;
  locale: string;
  storeName: string;
  /** What the store's language calls a customized cart line; starts the line's readable label. */
  lineLabel?: string;
  fetchImpl?: typeof fetch;
  /**
   * This tab's cart journal and cart-line draft hints. The session capability, draft quantity bases and the
   * latest unfinished design are shared by every tab (buyer-session.ts).
   */
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  onPriceRefresh?(source: BuyerConfig, request?: CartRequest): void;
  /**
   * Why this design can't be added as it is. `canRemoveGroup` says its own cart line is still there; the host offers it
   * only for a design opened from the cart.
   */
  onNeedsReview?(state: RepairState, request?: CartRequest): void;
  onReview?(review: DesignerQuoteReview, request?: CartRequest): void;
  /** The quantities of the edited design's own cart line changed outside the Designer (#397). */
  onCartLine?(observed: CartObservation): void;
  onApplied?(groups: DesiredGroup[]): void;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const api = createBuyerApi({
    proxyBase: input.proxyBase,
    productId: input.productId,
    country: input.country,
    marketId: input.marketId || undefined,
    companyLocationId: input.companyLocationId,
    fetchImpl,
  });
  const shared = sharedBuyerStorage();
  const custody = createSelectedDesignCustody({
    api,
    storage: input.storage,
    namespace: input.proxyBase,
    shared,
    session: () => readBuyerSession(shared, input.proxyBase)?.sessionId,
  });
  const journal = cartJournal(input.storage, input.cartRoot);
  const cart = createAjaxCartAdapter({
    root: input.cartRoot,
    fetchImpl,
    journal,
  });
  const artwork = createArtworkUpload({ api: api.artwork, includeStatusPreview: true });
  let source = input.source;
  /**
   * Designs of this product differ by their garments: name those ("Wit / L") so the buyer can tell the rows apart
   * before choosing one (#503). Other products keep their title only.
   */
  function variantDetail(group: DesiredGroup | undefined): { detail?: string } {
    if (!group || group.productId !== source.productId || isDefaultVariant(source.variants)) return {};
    const labels = group.variants.flatMap((variant) => {
      const label = source.variants
        .find((candidate) => bareVariantId(candidate.id) === bareVariantId(variant.variantId))
        ?.label.trim();
      return label ? [label] : [];
    });
    if (!labels.length) return {};
    const shown = labels.slice(0, 3).join(', ');
    return { detail: labels.length > 3 ? `${shown} +${labels.length - 3}` : shown };
  }
  /** A cart design as a row to choose. */
  function designRow(group: DesiredGroup, labels: Record<string, string>) {
    return {
      editable: true,
      // No real title: leave it out. The Designer names the row in its current language (#424).
      ...labelled(
        labels[group.productId] ??
          (group.productId === source.productId ? (source.title ?? source.selectedSetup?.product.title) : undefined),
      ),
      ...variantDetail(group),
      quantity: group.variants.reduce((total, variant) => total + variant.quantity, 0),
    };
  }
  /** The design a removal takes out: its product, garments and sides, so that designs of one product differ. */
  function removedDesign(group: DesiredGroup) {
    const sides = group.design.placements.flatMap(
      ({ placementId }) => source.placements.find(({ id }) => id === placementId)?.label ?? [],
    );
    const detail = [variantDetail(group).detail, sides.join(', ')].filter(Boolean).join(' · ');
    return {
      ...labelled(
        group.productId === source.productId ? (source.title ?? source.selectedSetup?.product.title) : undefined,
      ),
      ...(detail ? { detail } : {}),
      quantity: group.variants.reduce((sum, { quantity }) => sum + quantity, 0),
    };
  }
  const designs = new Map<string, DesiredGroup>();
  const completed = new Map<string, CartReceipt>();
  const acceptedAttempts = new Map<string, AcceptedCart>();
  const issuedSignatures = new Map<string, string>();
  const issuanceAttempted = new Set<string>();
  const prepared = new Map<string, Prepared>();
  const reviewSelections = new Map<string, DesiredGroup>();
  /** The designs last named by `cartDesigns`, by the same IDs. */
  const cartSelections = new Map<string, DesiredGroup>();
  const draftSaves = new Map<string, { group: DesiredGroup; original?: DesiredGroup }>();
  /** The design last sent to Review. */
  let reviewedId: string | undefined;
  const autosave = createDraftAutosave((id, group: DesiredGroup, signal) => {
    const original = designs.get(id);
    draftSaves.set(id, { group, original });
    // The same custody save as Review: same draft ID, CAS version and reopen pointers. Unchanged content writes nothing.
    return custody.save(id, group, original, signal, { onlyChanges: true });
  });
  function draftChanged(design: Design) {
    autosave.queue(design.id, () =>
      buildBuyerDesigner(source, { locale: input.locale, storeName: input.storeName }).draft(design),
    );
  }
  /**
   * A design saved earlier is empty again, or back at its cart line (#366). A new design is no longer offered after a
   * reload; a cart line's draft becomes the cart version again, so reopening the line starts from the cart.
   */
  function draftReverted(id: string) {
    autosave.cancel();
    const original = designs.get(id);
    if (original) {
      autosave.queue(id, () => original);
      return;
    }
    const saved = draftSaves.get(id);
    draftSaves.delete(id);
    if (saved) void custody.forget(id, saved.group).catch(() => {});
    else custody.forgetLatest(input.productId, id);
  }
  async function observe(signal?: AbortSignal): Promise<CartObservation> {
    const observed = await cart.read(signal);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const { customized: lines } = observed;
    if (!lines.length) return { cart: observed, groups: [], labels: {} };
    if (lines.length > BUYER_CART_CAPACITY.variants) throw capacityError();
    const answer = await api
      .private<Pick<BuyerCartItems, 'groups' | 'labels'> & Partial<Pick<BuyerCartItems, 'items'>>>(
        `cart-state?${BUYER_CART_ITEMS_QUERY}`,
        { lines },
        signal,
      )
      .catch((error: { code?: unknown }) => {
        // Only a server from before this question refuses a whole cart. Which items it means stays unknown.
        throw error.code === 'REVIEW_REQUIRED' ? new Error('Cart items could not be checked') : error;
      });
    const { groups, labels = {}, items } = answer;
    // An item without an answer, or that stays without its design, would leave the cart unseen.
    const answered = (key: string) => {
      const item = items?.find((candidate) => candidate.key === key);
      return !!item && (item.state !== 'keep' || !!groups[item.group ?? -1]);
    };
    if (items && !lines.every(({ key }) => answered(key))) throw new Error('Cart items could not be checked');
    return { cart: observed, groups, labels, ...(items ? { items } : {}) };
  }
  /** The cart's designs with `edited` in the place of its own one (`own`), and the lines that can't stay beside them. */
  function besides({ cart: { customized }, groups, items }: CartObservation, own: number, edited?: DesiredGroup) {
    const kept = groups.flatMap((group, index) =>
      index === own
        ? (edited ?? [])
        : (items?.find((item) => item.group === index)?.state ?? 'keep') === 'keep'
          ? [group]
          : [],
    );
    const leaving = customized.flatMap((line) => {
      const item = items?.find(({ key }) => key === line.key);
      return item && item.state !== 'keep' && (own < 0 || item.group !== own) ? [{ ...line, state: item.state }] : [];
    });
    return { groups: own < 0 && edited ? [...kept, edited] : kept, leaving };
  }
  /** Per product, the placement names behind the groups last sent to the server. */
  const placements = new Map<string, BuyerConfig['placements']>();
  /** Per variant, the garment price shown for the groups last sent to the server. */
  const garmentPrices = new Map<string, string | undefined>();
  const withLabels = (accepted: AcceptedCart, proposal: QuoteProposal | undefined) =>
    labelledBuckets(accepted.buckets, proposal, placements, input.lineLabel ?? 'Customized');
  /**
   * Brings designs to their products' current publication. One that can't be customized now, or a variant no longer for
   * sale, is left out and listed in `left`, except in `required`: those fail.
   */
  async function refreshGroups(wanted: DesiredGroup[], required: readonly DesiredGroup[], signal?: AbortSignal) {
    const labels = new Map<string, string>();
    const configs = new Map<string, Promise<BuyerConfig>>([[source.productId, Promise.resolve(source)]]);
    const left: { productId: string; quantity: number }[] = [];
    const refreshed: (DesiredGroup | undefined)[] = [];
    async function refresh(candidate: DesiredGroup): Promise<DesiredGroup | undefined> {
      let reading = configs.get(candidate.productId);
      if (!reading) {
        reading = api.config(signal, candidate.productId);
        configs.set(candidate.productId, reading);
      }
      const needed = required.includes(candidate);
      const config = await reading.catch((error: unknown) => {
        if (needed || !notCustomizable(error)) throw error;
      });
      signal?.throwIfAborted();
      if (!config || !offersDesign(config, candidate)) {
        if (needed) throw new Error('A customized cart choice needs explicit repair');
        return;
      }
      placements.set(candidate.productId, config.placements);
      for (const variant of config.variants) garmentPrices.set(bareVariantId(variant.id), variant.baseUnitMinor);
      const title = config.title ?? config.selectedSetup?.product.title;
      if (title) labels.set(candidate.productId, title);
      const variants = needed
        ? candidate.variants
        : candidate.variants.filter(({ variantId }) =>
            config.variants.some(({ id, available }) => available && bareVariantId(id) === bareVariantId(variantId)),
          );
      if (!variants.length) return;
      return {
        ...candidate,
        variants,
        configRevisionId: config.revisionId,
        revisionContentHash: config.contentHash,
      };
    }
    for (let offset = 0; offset < wanted.length; offset += 4)
      refreshed.push(...(await Promise.all(wanted.slice(offset, offset + 4).map(refresh))));
    const groups = refreshed.flatMap((group, index) => {
      const before = wanted[index];
      const quantity = before ? quantityOf(before) - (group ? quantityOf(group) : 0) : 0;
      if (before && quantity > 0) left.push({ productId: before.productId, quantity });
      return group ?? [];
    });
    return { labels, groups, left };
  }
  async function propose(
    groups: DesiredGroup[],
    observed: Awaited<ReturnType<typeof cart.read>>,
    signal?: AbortSignal,
  ) {
    const { companyLocationId: locationId } = input;
    const chosen = groups.flatMap((group) => group.variants.map((variant) => bareVariantId(variant.variantId)));
    return api.private<QuoteProposal>(
      'quote-proposals',
      {
        country: input.country,
        marketId: input.marketId,
        // The server quotes a company's prices only to a page that was shown them.
        ...(locationId && {
          company: { locationId, prices: Object.fromEntries(chosen.map((id) => [id, garmentPrices.get(id)])) },
        }),
        groups,
        capacity: {
          ordinaryLineCount: observed.ordinary.length,
          inputBytes: new TextEncoder().encode(JSON.stringify(observed.items)).byteLength,
        },
        observedFingerprint: await advisoryFingerprint(observed.fingerprint),
      },
      signal,
    );
  }
  let prepareController: AbortController | undefined;
  async function prepare(request: CartRequest) {
    if (issuanceAttempted.has(request.idempotencyKey))
      throw new Error('Reconcile the existing authorization before preparing a different quote');
    prepareController?.abort();
    const controller = new AbortController();
    prepareController = controller;
    const signal = AbortSignal.any([request.signal, controller.signal]);
    try {
      const observedRead = observe(signal);
      observedRead.catch(() => {});
      // The proposal does not wait for this read: the server re-checks the revision and re-prices
      // every group. The fresh config still gates presentation and takes precedence when it changed.
      const configRead = api.config(signal);
      configRead.catch(() => {});
      const observed = await observedRead;
      signal.throwIfAborted();
      // Show every owned group even if one cannot currently be repriced; unknown amounts stay unavailable.
      // Re-proposing an expired, displayed design keeps its total visible until the fresh proposal arrives.
      const displayed = prepared.get(request.idempotencyKey);
      const refreshingDisplayed =
        displayed?.signature === signature(request) && Date.parse(displayed.proposal.expiresAt) <= Date.now();
      reviewSelections.clear();
      const currentMapped = buildBuyerDesigner(source, { locale: input.locale, storeName: input.storeName });
      const currentGroup = currentMapped.desired(request.design);
      const exponent = currencyExponent(source.shopCurrency ?? '');
      if (!source.shopCurrency || exponent === undefined) throw new Error('Shop currency unavailable');
      const previous = designs.get(request.design.id);
      // This design's own cart line, also with quantities changed there; without one it is added as a new item.
      const own = previous
        ? observed.groups.findIndex(
            (candidate) => desiredGroupKey(candidate, false, false) === desiredGroupKey(previous, false, false),
          )
        : -1;
      const ownLine = observed.groups[own];
      const inCart = !!ownLine;
      const followed =
        !!previous && !!ownLine && desiredGroupKey(ownLine, true, false) !== desiredGroupKey(previous, true, false);
      if (followed) input.onCartLine?.(observed);
      const { groups: pendingGroups, leaving } = besides(observed, own, currentGroup);
      const pendingRows = [];
      let currentGroupId: string | undefined;
      const currentKey = desiredGroupKey(currentGroup);
      for (const candidate of pendingGroups) {
        const key = desiredGroupKey(candidate);
        const id = await advisoryFingerprint(key);
        signal.throwIfAborted();
        if (key === currentKey) currentGroupId = id;
        reviewSelections.set(id, candidate);
        pendingRows.push({ id, ...designRow(candidate, observed.labels) });
      }
      if (!refreshingDisplayed)
        input.onReview?.(
          {
            currency: source.shopCurrency,
            currentGroupId,
            exponent,
            customizedQuantity: pendingRows.reduce((total, row) => total + row.quantity, 0),
            groups: pendingRows,
          },
          request,
        );
      // The current revision maps the design; an unchanged revision maps it identically after refresh.
      const group: DesiredGroup = currentGroup;
      const original = ownLine ?? previous;
      draftSaves.set(request.design.id, { group, original });
      reviewedId = request.design.id;
      // The proposal does not read the draft, so the two run concurrently. The draft only lets the buyer reopen
      // this design later, so a failed save never blocks the quote (#337). It leaves the reopen pointer as it was:
      // none, or an earlier save from this visit. The storefront has no logging channel to record it.
      const saving = custody.save(request.design.id, group, original, signal).catch(() => {});
      const proposing = refreshGroups(pendingGroups, [group], signal).then(async ({ labels, groups, left }) => {
        signal.throwIfAborted();
        assertCartCapacity(groups, observed.cart.ordinary.length);
        const proposal = await propose(groups, observed.cart, signal);
        return { labels, proposal, groups, left };
      });
      const quoting = Promise.all([saving, proposing]).then(([, quoted]) => quoted);
      quoting.catch(() => {});
      const refreshed = await configRead;
      signal.throwIfAborted();
      // Stable IDs and unchanged publication permit amount refresh without replacing the editing state.
      if (refreshed.revisionId !== source.revisionId || refreshed.contentHash !== source.contentHash) {
        let available = false;
        try {
          buildBuyerDesigner(refreshed, { locale: input.locale, storeName: input.storeName });
          available = true;
        } catch {}
        const removals = { canRemoveGroup: inCart, canRemoveAll: observed.cart.customized.length > 0 };
        input.onNeedsReview?.(
          // An edited design whose cart line is gone, or has no size left to switch to, cannot simply be continued.
          available && (!previous || (inCart && refreshed.variants.some((variant) => variant.available)))
            ? { cause: 'product-changed', ...removals }
            : { cause: 'review-required', canStart: available, ...removals },
          request,
        );
        throw new Error('Published configuration changed; review the current product configuration');
      }
      buildBuyerDesigner(refreshed, { locale: input.locale, storeName: input.storeName });
      source = refreshed;
      input.onPriceRefresh?.(refreshed, request);
      const { labels, proposal, groups, left } = await quoting;
      signal.throwIfAborted();
      if (
        proposal.currency !== source.shopCurrency ||
        proposal.exponent !== exponent ||
        Date.parse(proposal.expiresAt) <= Date.now()
      )
        throw new Error('Current quote unavailable');
      prepared.set(request.idempotencyKey, {
        signature: signature(request),
        proposal,
        groups,
        baseline: observed.cart,
        group,
        leaving: [
          ...leaving.map(({ key, quantity }) => ({ quantity, title: observed.cart.shown.get(key)?.title })),
          ...left.map(({ productId, quantity }) => ({ quantity, title: observed.labels[productId] })),
        ],
        followed,
      });
      // A click may already be queued with a pending display ID. Keep its owned
      // edit alias until the next prepare; it grants no purchase authority.
      for (const candidate of proposal.groups)
        if (candidate.selection && candidate.canonicalIdentitySha256)
          reviewSelections.set(candidate.canonicalIdentitySha256, candidate.selection);
      input.onReview?.(
        {
          currency: proposal.currency,
          currentGroupId: proposal.groups.find(
            (candidate) =>
              candidate.selection && desiredGroupKey(candidate.selection, false) === desiredGroupKey(group, false),
          )?.canonicalIdentitySha256,
          exponent: proposal.exponent,
          expiresAt: proposal.expiresAt,
          totalMinor: proposal.totalMinor,
          customizedQuantity: proposal.customizedQuantity,
          groups: proposal.groups.map((group, index) => ({
            id: group.canonicalIdentitySha256 ?? `${group.productId}-${index}`,
            editable: !!group.selection,
            ...labelled(labels.get(group.productId)),
            ...variantDetail(group.selection),
            quantity: group.quantity,
            baseTotalMinor: group.baseTotalMinor,
            totalMinor: group.totalMinor,
          })),
        },
        request,
      );
      return { expiresAt: proposal.expiresAt };
    } finally {
      controller.abort();
      if (prepareController === controller) prepareController = undefined;
    }
  }
  const renewArtwork: NonNullable<DesignerPorts['artwork']['renew']> = async (selected, request) => {
    let assetExpiresAt = selected.assetExpiresAt;
    if (!assetExpiresAt) {
      const status = await api.artwork<{ state: string; expiresAt: string }>(`/api/artwork/${selected.id}/status`, {
        signal: request.signal,
      });
      if (status.state !== 'USABLE') throw Object.assign(new Error('Artwork unavailable'), { status: 410 });
      assetExpiresAt = status.expiresAt;
    }
    const preview = await artwork.renew(
      {
        assetId: selected.id,
        url: selected.url,
        aspectRatio: selected.width / selected.height,
        expiresAt: selected.previewExpiresAt ?? '',
        assetExpiresAt,
      },
      request.signal,
    );
    return {
      ...selected,
      url: preview.url,
      width: preview.aspectRatio * 1000,
      height: 1000,
      ...(preview.pixels ? { pixels: preview.pixels } : {}),
      previewExpiresAt: preview.expiresAt,
      assetExpiresAt: preview.assetExpiresAt,
    };
  };
  const ports: DesignerPorts = {
    review: { prepare },
    draft: { changed: draftChanged, reverted: draftReverted },
    artwork: {
      renew: renewArtwork,
      apply: renewArtwork,
      async upload(file, request) {
        const preview = await artwork.upload(
          file,
          (state) => request.onProgress?.(state === 'processing' ? 'processing' : 'uploading'),
          request.signal,
        );
        custody.fileNames.set(preview.assetId, file.name);
        return {
          id: preview.assetId,
          name: file.name,
          url: preview.url,
          width: preview.aspectRatio * 1000,
          height: 1000,
          ...(preview.pixels ? { pixels: preview.pixels } : {}),
          previewExpiresAt: preview.expiresAt,
          assetExpiresAt: preview.assetExpiresAt,
        };
      },
    },
    cart: {
      async commit(request) {
        // Review saved this design; a late autosave must not race the cart write or re-point it as unfinished.
        autosave.cancel();
        const issuedSignature = issuedSignatures.get(request.idempotencyKey);
        if (issuedSignature !== undefined && issuedSignature !== signature(request))
          throw new Error(
            'The existing authorization belongs to a different design. Reconcile it before applying changes.',
          );
        const completedReceipt = completed.get(request.idempotencyKey);
        if (completedReceipt) return { ...completedReceipt, requestId: request.requestId };
        if (request.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        let review = prepared.get(request.idempotencyKey);
        let accepted = acceptedAttempts.get(request.idempotencyKey);
        if (!accepted) {
          const displayedHash = review?.signature === signature(request) ? review.proposal.hash : undefined;
          if (
            !review ||
            review.signature !== signature(request) ||
            (!issuanceAttempted.has(request.idempotencyKey) && Date.parse(review.proposal.expiresAt) <= Date.now())
          ) {
            request.onPreparing?.();
            const presentation = await prepare(request);
            const fresh = prepared.get(request.idempotencyKey);
            // An expired proposal for the displayed design is replaced in the same click only when the
            // fresh material hash equals the displayed one: that is the same reviewed terms (owner, 10 Nov 2026).
            if (
              !displayedHash ||
              fresh?.signature !== signature(request) ||
              fresh.proposal.hash !== displayedHash ||
              fresh.followed
            )
              throw Object.assign(new Error('Review the refreshed quote before applying it'), {
                reviewRequired: true,
                ...presentation,
              });
            review = fresh;
          }
          // A prepared, current quote stays in "Adding to cart"; only actual re-preparation or a
          // failure before issuance is reported as preparation (no "Preparing quote" flash).
          let current: CartSnapshot;
          try {
            current = await cart.read();
          } catch (error) {
            if (!issuanceAttempted.has(request.idempotencyKey)) request.onPreparing?.();
            throw error;
          }
          if (!issuanceAttempted.has(request.idempotencyKey) && current.fingerprint !== review.baseline.fingerprint) {
            request.onPreparing?.();
            const presentation = await prepare(request);
            throw Object.assign(new Error('Cart changed; review the refreshed quote'), {
              reviewRequired: true,
              ...presentation,
            });
          }
          // The final user action accepts only the hash displayed by the prepared review.
          request.signal.throwIfAborted();
          request.onMutating?.();
          issuedSignatures.set(request.idempotencyKey, signature(request));
          issuanceAttempted.add(request.idempotencyKey);
          // An acceptance may be ambiguous: keep the exact proposal/key for retry, never re-propose here.
          try {
            accepted = await api.private<AcceptedCart>(
              `quote-proposals/${review.proposal.proposalId}/accept`,
              { hash: review.proposal.hash, idempotencyKey: request.idempotencyKey },
              request.signal,
            );
            request.signal.throwIfAborted();
          } catch (error) {
            request.signal.throwIfAborted();
            if (
              error &&
              typeof error === 'object' &&
              'acceptanceOutcome' in error &&
              error.acceptanceOutcome === 'declined' &&
              prepared.get(request.idempotencyKey) === review &&
              issuedSignatures.get(request.idempotencyKey) === signature(request)
            ) {
              let canStart = false,
                canContinue = false,
                targetAvailable = false,
                canRemoveAll = false;
              let soldOut: BuyerConfig | undefined;
              try {
                const [latest, observed] = await Promise.all([api.config(request.signal), observe(request.signal)]);
                request.signal.throwIfAborted();
                canRemoveAll = observed.cart.customized.length > 0;
                const original = designs.get(request.design.id);
                targetAvailable =
                  !!original &&
                  observed.groups.some(
                    (candidate) => desiredGroupKey(candidate, false, false) === desiredGroupKey(original, false, false),
                  );
                buildBuyerDesigner(latest, { locale: input.locale, storeName: input.storeName });
                canStart = latest.ready;
                // An edited cart line with no size left to switch to keeps the view that offers its removal.
                canContinue =
                  canStart && (!original || (targetAvailable && latest.variants.some((variant) => variant.available)));
                // Only with the same publication and cart line is the sold-out selection all there is to review.
                if (
                  canContinue &&
                  latest.revisionId === source.revisionId &&
                  latest.contentHash === source.contentHash &&
                  hasSoldOutVariant(review.group, latest)
                )
                  soldOut = latest;
              } catch {
                /* Unavailable observations grant no recovery capability. */
              }
              request.signal.throwIfAborted();
              if (
                prepared.get(request.idempotencyKey) !== review ||
                issuedSignatures.get(request.idempotencyKey) !== signature(request)
              )
                throw error;
              prepared.delete(request.idempotencyKey);
              issuanceAttempted.delete(request.idempotencyKey);
              issuedSignatures.delete(request.idempotencyKey);
              if (soldOut) {
                // The Designer names a sold-out selection itself and leads back to Quantities (#1094).
                source = soldOut;
                input.onPriceRefresh?.(soldOut, request);
              } else
                input.onNeedsReview?.(
                  canContinue
                    ? { cause: 'product-changed', canRemoveGroup: targetAvailable, canRemoveAll }
                    : { cause: 'review-required', canStart, canRemoveGroup: targetAvailable, canRemoveAll },
                  request,
                );
            } else if (
              error &&
              typeof error === 'object' &&
              'status' in error &&
              error.status === 409 &&
              'code' in error &&
              error.code === 'REVIEW_REQUIRED' &&
              prepared.get(request.idempotencyKey) === review &&
              issuedSignatures.get(request.idempotencyKey) === signature(request)
            ) {
              // A plain 409 REVIEW_REQUIRED (republished, price or stock changed) committed nothing: like a changed
              // cart, retire this proposal and show the current terms, never resend the same acceptance (#337).
              // A changed publication routes to repair inside prepare.
              prepared.delete(request.idempotencyKey);
              issuanceAttempted.delete(request.idempotencyKey);
              issuedSignatures.delete(request.idempotencyKey);
              request.onPreparing?.();
              const presentation = await prepare(request);
              throw Object.assign(new Error('Review the current terms before applying them'), {
                reviewRequired: true,
                ...presentation,
              });
            }
            throw error;
          }
          acceptedAttempts.set(request.idempotencyKey, accepted);
        }
        request.signal.throwIfAborted();
        request.onMutating?.();
        // Cancelling or unmounting ends waits for a throttled cart read, never a cart write in flight.
        const applied = await cart.apply(withLabels(accepted, review?.proposal), {
          expectedFingerprint: review?.baseline.fingerprint ?? '',
          signal: request.signal,
        });
        // `late_effects_possible` only repeats that an earlier unknown write was retired by explicit repair:
        // the cart is at the reviewed state, and its tombstone still refuses a late carrier.
        if (applied.status !== 'applied' || !applied.cart) {
          const reason = applied.reason;
          if (
            reason === 'cart_changed' ||
            reason === 'vector_mismatch' ||
            reason === 'mutation_unresolved' ||
            reason === 'rejected'
          ) {
            // Never reapply this accepted set: the baseline is stale, its outcome unknown or Shopify refused it.
            acceptedAttempts.delete(request.idempotencyKey);
            prepared.delete(request.idempotencyKey);
            issuanceAttempted.delete(request.idempotencyKey);
            issuedSignatures.delete(request.idempotencyKey);
          }
          if (reason === 'mutation_unresolved') {
            // An unknown write blocks this tab until the buyer confirms a repair, even with no visible line (#339).
            input.onNeedsReview?.({ cause: 'unresolved-write' }, request);
          } else if (reason === 'cart_changed' || reason === 'vector_mismatch') {
            request.onPreparing?.();
            const presentation = await prepare(request);
            throw Object.assign(new Error('Cart changed; review the refreshed quote'), {
              reviewRequired: true,
              ...presentation,
            });
          } else if (reason === 'busy') {
            // Another tab or the repair view is applying the cart. The accepted set is kept, so Retry applies it.
            throw Object.assign(new Error('Cart update in progress elsewhere'), { code: 'CART_BUSY' });
          } else if (reason === 'rejected') {
            // A definite refusal (typically stock) that left nothing pending: say so, never "uncertain".
            throw Object.assign(new Error('Shopify refused the cart update'), {
              cartRejected: true,
              // Only Shopify's 422 is a stock or limit refusal; other 4xx get neutral wording.
              stock: applied.refusal === 422,
              ...(applied.undone ? { undone: applied.undone } : {}),
              ...(applied.detail ? { detail: applied.detail } : {}),
            });
          }
          throw new Error('Cart needs review; an uncertain update is never retried automatically');
        }
        const count = review?.leaving.reduce((total, { quantity }) => total + quantity, 0);
        if (count)
          try {
            journal.writeRemoved(count, count === 1 ? review?.leaving[0]?.title : undefined);
          } catch {
            /* The cart page then says nothing: the item is in the cart. */
          }
        const selected =
          review?.group ??
          buildBuyerDesigner(source, { locale: input.locale, storeName: input.storeName }).desired(request.design);
        const appliedGroups = accepted.desired.filter(
          (group) => desiredGroupKey(group, false) === desiredGroupKey(selected, false),
        );
        if (appliedGroups.length === 1 && appliedGroups[0]) {
          designs.set(request.design.id, appliedGroups[0]);
          await custody.rebase(request.design.id, appliedGroups[0]).catch(() => {});
          if (desiredGroupKey(appliedGroups[0]) !== desiredGroupKey(selected))
            await custody
              .save(request.design.id, appliedGroups[0], appliedGroups[0], request.signal)
              .catch(async () => custody.forget(request.design.id, appliedGroups[0]!))
              .catch(() => {});
        } else designs.delete(request.design.id);
        // In the cart now, it is no longer the product's unfinished design (#347).
        custody.forgetLatest(selected.productId, request.design.id);
        await api
          .confirmCartApplication(accepted.applicationId, {
            fingerprint: await advisoryFingerprint(applied.cart.fingerprint),
            vector: accepted.buckets,
          })
          .catch(() => {});
        const receipt: CartReceipt = {
          kind: 'applied',
          requestId: request.requestId,
          designId: request.design.id,
          operation: request.operation,
          authority: 'shopify',
        };
        completed.set(request.idempotencyKey, receipt);
        input.onApplied?.(accepted.desired);
        window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
        return receipt;
      },
    },
  };
  async function restoreArtwork(group: DesiredGroup, signal?: AbortSignal) {
    const assets = [];
    const ids = [
      ...new Set(
        group.design.placements.flatMap((placement) =>
          placement.artwork.kind === 'revision' ? [placement.artwork.revisionId] : [],
        ),
      ),
    ];
    for (let offset = 0; offset < ids.length && !signal?.aborted; offset += ARTWORK_RESTORE_CONCURRENCY) {
      const batch = await Promise.all(
        ids.slice(offset, offset + ARTWORK_RESTORE_CONCURRENCY).map(async (id) => {
          try {
            const preview = await api.artwork<{
              url: string;
              mimeType?: string;
              width: number;
              height: number;
              expiresAt: string;
            }>(`/api/artwork/${id}/preview`, { signal });
            if (
              !/^https:\/\//.test(preview.url) ||
              !Number.isFinite(preview.width) ||
              !Number.isFinite(preview.height) ||
              preview.width <= 0 ||
              preview.height <= 0 ||
              !(Date.parse(preview.expiresAt) > Date.now())
            )
              return undefined;
            return {
              id,
              // Drafts keep IDs only, this tab the file names. The Designer labels a nameless artwork in its language.
              name: custody.fileNames.get(id) ?? '',
              url: preview.url,
              width: preview.width,
              height: preview.height,
              ...rasterPixels(preview.mimeType, preview.width, preview.height),
              previewExpiresAt: preview.expiresAt,
            };
          } catch {
            // An unavailable artwork stays missing.
            return undefined;
          }
        }),
      );
      assets.push(...batch.filter((asset) => asset !== undefined));
    }
    return assets;
  }
  let removal:
    | { baseline: CartSnapshot; groups: DesiredGroup[]; proposal?: QuoteProposal; accepted?: AcceptedCart; key: string }
    | undefined;
  async function prepareRemoval(target?: DesiredGroup): Promise<DesignerQuoteReview> {
    const observed = target ? await observe() : undefined;
    // Removing everything stays available with no visible line: it retires an unknown earlier write (#339).
    const baseline = observed?.cart ?? (await cart.read());
    let removed = removedProducts(baseline);
    let groups: DesiredGroup[] = [];
    if (target && observed) {
      const own = observed.groups.findIndex((group) => desiredGroupKey(group) === desiredGroupKey(target));
      if (own < 0) throw new Error('Customized cart changed');
      const rest = besides(observed, own);
      groups = rest.groups;
      // What can't stay beside the rest leaves too, and is listed with it.
      const customized = rest.leaving.filter(({ state }) => state === 'named');
      removed = [removedDesign(target), ...removedProducts({ ...baseline, customized })];
    }
    const { labels, groups: retained } = await refreshGroups(groups, groups);
    groups = retained;
    // The cart names the currency: a product whose prices cannot be shown can still be taken out of it.
    const { currency } = baseline;
    let proposal: QuoteProposal | undefined;
    if (groups.length) {
      // Native cart edits may have taken the retained designs over the limit: named as when adding (#371).
      assertCartCapacity(groups, baseline.ordinary.length);
      proposal = await propose(groups, baseline);
      if (
        proposal.currency !== currency ||
        proposal.exponent !== currencyExponent(currency) ||
        Date.parse(proposal.expiresAt) <= Date.now()
      )
        throw new Error('Current quote unavailable');
    }
    removal = { baseline, groups, proposal, key: crypto.randomUUID() };
    return {
      currency,
      // Without a proposal nothing customized remains, so the review shows no amount.
      exponent: proposal?.exponent ?? 0,
      totalMinor: proposal?.totalMinor ?? '0',
      customizedQuantity: proposal?.customizedQuantity ?? 0,
      removed,
      groups:
        proposal?.groups.map((group) => ({
          id: group.canonicalIdentitySha256 ?? group.productId,
          ...labelled(labels.get(group.productId)),
          ...variantDetail(group.selection),
          quantity: group.quantity,
          totalMinor: group.totalMinor,
        })) ?? [],
    };
  }
  async function confirmRemoval() {
    const reviewed = removal;
    if (!reviewed) throw new Error('Removal review required');
    if (reviewed.proposal && !reviewed.accepted) {
      if (Date.parse(reviewed.proposal.expiresAt) <= Date.now()) throw new Error('Removal review expired');
      // Exact proposal/key survives an ambiguous acceptance; no new quote or consent is fabricated.
      reviewed.accepted = await api.private<AcceptedCart>(`quote-proposals/${reviewed.proposal.proposalId}/accept`, {
        hash: reviewed.proposal.hash,
        idempotencyKey: reviewed.key,
      });
    }
    const buckets = reviewed.accepted?.buckets ?? [];
    const result = await cart.apply(reviewed.accepted ? withLabels(reviewed.accepted, reviewed.proposal) : [], {
      expectedFingerprint: reviewed.baseline.fingerprint,
      repair: buckets.length === 0,
      removal: true,
    });
    // Another tab or the Designer is applying the cart. The reviewed removal and its accepted set are kept, so Retry
    // applies the same set (#371).
    if (result.reason === 'busy')
      throw Object.assign(new Error('Cart update in progress elsewhere'), { code: 'CART_BUSY' });
    // Explicit removal is how an unknown earlier write is retired; its tombstone stays for late carriers until a
    // later successful repair or removal observes none of its lines, or it expires (#371).
    if (result.status !== 'applied' || !result.cart) throw new Error('Cart removal remains unresolved');
    if (reviewed.accepted)
      await api
        .private(`cart-applications/${reviewed.accepted.applicationId}/confirm`, {
          fingerprint: await advisoryFingerprint(result.cart.fingerprint),
          vector: buckets,
        })
        .catch(() => {});
    removal = undefined;
    input.onApplied?.(reviewed.accepted?.desired ?? []);
    window.dispatchEvent(new CustomEvent('insignia-cart-updated'));
  }
  /** The Designer closes: the buyer may leave the page before the next autosave. */
  function saveDraftNow() {
    autosave.flush();
    custody.flush();
  }
  async function discardDrafts() {
    autosave.cancel();
    for (const [id, saved] of draftSaves) {
      await custody.forget(id, saved.group);
      if (saved.original) await custody.forget(id, saved.original);
    }
    draftSaves.clear();
  }
  return {
    ports,
    observe,
    saveDraftNow,
    restoreArtwork,
    async restoreSaved(group: DesiredGroup, signal?: AbortSignal) {
      const restored = await custody.restore(group, signal, (id) => {
        draftSaves.set(id, { group, original: group });
      });
      if (restored) draftSaves.set(restored.id, { group: restored.value, original: group });
      return restored;
    },
    /** Whether an unfinished design of this session may be offered; reads only browser storage (#347). */
    hasLatestDraft: () => custody.hasLatest(input.productId),
    /**
     * The product's latest unfinished design, registered for explicit abandonment (Start new). The server keeps a
     * draft after it is applied, so one this session's cart already holds is not unfinished: an Add whose answer
     * was lost, or another tab's Add after this one continued it, leaves its pointer behind. It is dropped here.
     */
    async restoreLatest(signal?: AbortSignal) {
      const latest = await custody.latest(input.productId, signal);
      if (!latest) return null;
      const draft = desiredGroupKey(latest.value, false, false);
      if ((await observe(signal)).groups.some((group) => desiredGroupKey(group, false, false) === draft)) {
        custody.forgetLatest(input.productId, latest.id);
        return null;
      }
      draftSaves.set(latest.id, { group: latest.value });
      return latest;
    },
    /**
     * Saves the reviewed design for the product's changed publication, so it can be reopened there: the server refuses
     * a draft of an older one, and checks here that every choice is still offered. False when it cannot be used there: it is
     * discarded, never an older save of it offered instead. Any other failure rejects, and the open Designer keeps it.
     * `line`: the design's cart line as it is now. Quantities the buyer changed here win over its own.
     */
    async carryDraft(latest: BuyerConfig, line?: DesiredGroup) {
      autosave.cancel();
      const reviewed = reviewedId === undefined ? undefined : draftSaves.get(reviewedId);
      if (reviewedId === undefined || !reviewed) throw new Error('No reviewed design to continue');
      const group = { ...reviewed.group, configRevisionId: latest.revisionId, revisionContentHash: latest.contentHash };
      const edited =
        !!reviewed.original &&
        desiredGroupKey({ ...reviewed.original, design: reviewed.group.design }) !== desiredGroupKey(reviewed.group);
      try {
        await custody.save(reviewedId, group, edited && line ? line : reviewed.original);
        return true;
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (code !== 'REVIEW_REQUIRED' && code !== 'POSITION_INVALID' && code !== 'ARTWORK_EXPIRED') throw error;
        // Republished once more meanwhile: that is not a verdict on the design, so Retry stays.
        if (code === 'REVIEW_REQUIRED' && (await api.config()).revisionId !== latest.revisionId) throw error;
        await discardDrafts();
        return false;
      }
    },
    discardDrafts,
    prepareRemoval,
    confirmRemoval,
    /**
     * The observed design one signed line belongs to. `null` when the line is no longer in the cart; `undefined` when
     * the design isn't this session's to change.
     */
    async designOf(line: string, { cart: { customized }, groups, items }: CartObservation, signal?: AbortSignal) {
      const lines = customized.filter(({ properties }) => properties[LINE] === line);
      if (!lines.length) return null;
      if (items) return groups[items.find(({ key }) => key === lines[0]?.key)?.group ?? -1];
      if (groups.length === 1) return groups[0];
      // A server from before the answer per line names the design for that line alone.
      const [own] = (await api.private<{ groups: DesiredGroup[] }>('cart-state', { lines }, signal)).groups;
      const key = own && desiredGroupKey(own, false, false);
      return groups.find((group) => desiredGroupKey(group, false, false) === key);
    },
    selectionFor: (id: string) => reviewSelections.get(id) ?? cartSelections.get(id),
    /** The observed cart's designs, to open another one than `current`. */
    async cartDesigns({ groups, labels }: CartObservation, current: DesiredGroup) {
      const rows = await Promise.all(
        groups.map(async (group) => ({
          id: await advisoryFingerprint(desiredGroupKey(group)),
          ...designRow(group, labels),
        })),
      );
      cartSelections.clear();
      rows.forEach(({ id }, index) => {
        const group = groups[index];
        if (group) cartSelections.set(id, group);
      });
      return { currentGroupId: await advisoryFingerprint(desiredGroupKey(current)), groups: rows };
    },
    registerDesign: (designId: string, group: DesiredGroup) => designs.set(designId, structuredClone(group)),
  };
}
