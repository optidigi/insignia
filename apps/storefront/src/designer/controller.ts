import type { ProductPageSelection } from '../../../../frontend/designer/src/model';
import type { BuyerConfig, DesiredGroup } from '../buyer';
import { createBuyerApi } from '../buyer';
import { LINE } from '../cart-line';
import { leaveDesigner } from './back-entry';
import { createDesignerFrame } from './frame-host';
import { desiredGroupKey, restorableDesign } from './group-key';
import { type CartObservation, createLiveDesignerPorts } from './live-ports';
import { createDesignerModal, designerLanguageReady, designerRefusal, prepareDesignerLanguage } from './modal';
import { buildBuyerDesigner } from './published';

type DesignerRecord = {
  frame: ReturnType<typeof createDesignerFrame>;
  live: ReturnType<typeof createLiveDesignerPorts>;
  /** A design opened from its cart line re-reads that line before it is shown again (#397). */
  reopen?(signal: AbortSignal): Promise<void>;
};
// Like the first opening's loading limit: a reopening never waits longer for the cart.
const REOPEN_CART_READ_MS = 10_000;
/** A publication without a method, side or price to offer can't be customized, as one that was taken off. */
function designerFor(source: BuyerConfig, options: Parameters<typeof buildBuyerDesigner>[1]) {
  try {
    return buildBuyerDesigner(source, options);
  } catch {
    throw designerRefusal('NOT_FOUND');
  }
}
/** One selected state machine; switching cart designs confirms discarding unfinished edits. */
export async function mountLiveDesigner(input: {
  modal?: ReturnType<typeof createDesignerModal>;
  source: BuyerConfig;
  initiallyHidden?: boolean;
  proxyBase: string;
  cartRoot: string;
  country: string;
  marketId: string;
  companyLocationId?: string;
  locale: string;
  storeName: string;
  lineLabel?: string;
  lineMore?: string;
  repair: boolean;
  /** The signed cart line whose design to open; otherwise the first one of the product. */
  line?: string;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  onClose(): void;
  onError(): void;
  isCurrent(): boolean;
  /** The variant and quantity chosen on the product page, read each time the Designer opens (#499). */
  productPageSelection?(): ProductPageSelection | undefined;
  /** Shopify Liquid observations for the product page in this buyer's country. */
  unavailableVariantIds?: ReadonlySet<string>;
  listedVariantIds?: ReadonlySet<string>;
}) {
  if (input.initiallyHidden && input.repair) throw new Error('Background cart recovery is unavailable');
  await prepareDesignerLanguage(input.locale);
  const api = createBuyerApi({
    proxyBase: input.proxyBase,
    productId: input.source.productId,
    country: input.country,
    marketId: input.marketId || undefined,
    companyLocationId: input.companyLocationId,
  });
  const lifetime = new AbortController();
  let pendingModal: ReturnType<typeof createDesignerModal> | undefined;
  let pendingRead: AbortController | undefined;
  let active: DesignerRecord | undefined;
  let openingModal = input.modal;
  let destroyed = false;
  let initiallyHidden = input.initiallyHidden === true;
  let preparationFailed = false;
  let selectionGeneration = 0;
  /** The design of `line`, and whether another one took its place in this Designer. */
  let lineDesign: string | undefined;
  let movedOn = false;
  /** What a new design opens on: the page's publication, or the newer one found since. */
  let newDesignSource = input.source;
  // Only an editable Designer will make private calls (upload, draft, quote).
  let editable = false;
  const current = () => !destroyed && input.isCurrent();
  function openNativeCart() {
    if (current()) leaveDesigner(`${input.cartRoot}cart`);
  }
  function close() {
    active?.live.saveDraftNow();
    active?.frame.hide();
    input.onClose();
  }
  function discard(record: DesignerRecord) {
    record.frame.destroy();
    if (active === record) active = undefined;
  }
  async function show(group?: DesiredGroup, signal = lifetime.signal): Promise<void> {
    const generation = ++selectionGeneration;
    if (!current()) return;
    // The buyer may have switched language inside an earlier frame (a stored choice): the host's own copy
    // (loading, retry, the frame's title) needs that language too, which may not be loaded here yet.
    await prepareDesignerLanguage(input.locale);
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    let source = newDesignSource;
    if (group) source = await api.config(signal, group.productId);
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    const options = {
      locale: input.locale,
      storeName: input.storeName,
      ...(!input.repair && !group && source.productId === input.source.productId
        ? { unavailableVariantIds: input.unavailableVariantIds, listedVariantIds: input.listedVariantIds }
        : {}),
    };
    let mapped = designerFor(source, options);
    let record: DesignerRecord;
    const refreshedPreviews = new Set<string>();
    const sameDesign = (candidate: DesiredGroup) =>
      !!group && desiredGroupKey(candidate, false, false) === desiredGroupKey(group, false, false);
    const live = createLiveDesignerPorts({
      ...input,
      source,
      productId: source.productId,
      onUnresolvedWrite(request) {
        record.frame.repair(request);
      },
      onPriceRefresh(next, request) {
        const republished = next.revisionId !== source.revisionId || next.contentHash !== source.contentHash;
        source = next;
        mapped = buildBuyerDesigner(next, options);
        if (!group) newDesignSource = next;
        record.frame.prices(mapped.config, next.wording, request);
        // The cart's own version of this design, in the choices the product has now.
        if (republished && restored && original)
          record.frame.cartLine(mapped.fit(original, restored.initialDesign.id).design);
      },
      onUnavailable(error) {
        if (current() && active === record) void retryInitialization(() => Promise.reject(error));
      },
      onReview(quote, request) {
        record.frame.review(quote, request);
      },
      onCartLine(observed) {
        void followCart(observed);
      },
    });
    let restored:
      | {
          initialDesign: ReturnType<ReturnType<typeof buildBuyerDesigner>['restore']>;
          initialBaseline: ReturnType<ReturnType<typeof buildBuyerDesigner>['restore']>;
          initialArtworks: Awaited<ReturnType<typeof live.restoreArtwork>>;
          cartDesigns: Awaited<ReturnType<typeof live.cartDesigns>>;
          productChanged?: boolean;
        }
      | undefined;
    let original: DesiredGroup | undefined;
    if (group) {
      const observed = await live.observe(signal);
      original = observed.groups.find(sameDesign);
      if (!original) {
        if (!current() || signal.aborted || generation !== selectionGeneration) return;
        // It left the cart meanwhile: what the cart holds now decides, else a new design.
        return input.repair ? showOwned(signal) : show(undefined, signal);
      }
      const retained = await live.restoreSaved(original, signal);
      const id = retained?.id ?? crypto.randomUUID();
      const opened = mapped.fit(
        restorableDesign(original, retained?.value, retained?.cartQuantitiesChanged === true),
        id,
      );
      live.registerDesign(id, original);
      restored = {
        initialDesign: opened.design,
        initialBaseline: mapped.fit(original, id).design,
        initialArtworks: await live.restoreArtwork(retained?.value ?? original, signal),
        cartDesigns: await live.cartDesigns(observed, original),
        ...(opened.complete ? {} : { productChanged: true }),
      };
    }
    // An unfinished new design from an earlier page load, another tab or a browser restart (#347).
    let resumed:
      | {
          resumeDraft: ReturnType<ReturnType<typeof buildBuyerDesigner>['restore']>;
          initialArtworks: Awaited<ReturnType<typeof live.restoreArtwork>>;
        }
      | undefined;
    let draftUnavailable = false;
    if (!group) {
      // Reading it uses the buyer session, so it waits for the buyer to open the Designer.
      if (initiallyHidden && live.hasLatestDraft()) return;
      if (!initiallyHidden)
        try {
          const draft = await live.restoreLatest(signal);
          if (draft && ['choice-unavailable', 'configuration-unavailable'].includes(draft.compatibility)) {
            // Its choices are no longer offered: it is discarded, and the clean Designer says why (owner decision).
            await live.discardDrafts();
            draftUnavailable = true;
          } else if (draft) {
            // A size that left the Online Store since then is dropped; the artwork and the other sizes are kept.
            const { design } = mapped.fit(draft.value, draft.id);
            if (design.prints.length > 0 || design.variants?.some((variant) => variant.quantity > 0))
              resumed = {
                resumeDraft: design,
                initialArtworks: await live.restoreArtwork(draft.value, signal),
              };
          }
        } catch {
          // A draft that cannot be read now is not offered; the Designer starts clean.
        }
    }
    /**
     * The cart may have changed natively under this Designer (#341, #397): the edit now replaces its line as it is, and
     * the designs to choose from are the ones there now, also when the line of this one has gone.
     */
    async function followCart(observed: CartObservation) {
      if (!restored || !original) return;
      const [line, ...more] = observed.groups.filter(sameDesign);
      if (line && !more.length && desiredGroupKey(line) !== desiredGroupKey(original)) {
        original = line;
        live.registerDesign(restored.initialDesign.id, original);
        // Quantities the buyer did not edit follow the cart, so Update cart cannot revert it.
        record.frame.cartLine(mapped.fit(original, restored.initialDesign.id).design);
      }
      record.frame.cartDesigns(await live.cartDesigns(observed, original));
    }
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    const modal = openingModal;
    openingModal = undefined;
    const frame = createDesignerFrame({
      modal,
      initiallyHidden,
      ...(input.productPageSelection ? { productPageSelection: input.productPageSelection } : {}),
      config: mapped.config,
      title: source.title,
      onInitializationRetry: () => retryInitialization((signal) => show(group, signal)),
      async onRepair(action) {
        if (action === 'retry') {
          await followCart(await live.observe());
          record.frame.repaired();
          return;
        }
        if (action === 'remove-all') return live.prepareRemoval();
        await live.confirmRemoval();
        discard(record);
        close();
        openNativeCart();
      },

      wording: source.wording,
      onPreviewFailure(url) {
        if (initiallyHidden) {
          preparationFailed = true;
          return;
        }
        if (refreshedPreviews.has(url)) return;
        refreshedPreviews.add(url);
        void api
          .config(lifetime.signal, source.productId)
          .then((latest) => {
            if (
              !current() ||
              active !== record ||
              latest.revisionId !== source.revisionId ||
              latest.contentHash !== source.contentHash
            )
              return;
            record.frame.previews(buildBuyerDesigner(latest, options).config.colors);
          })
          .catch(() => {});
      },
      ports: live.ports,
      locale: options.locale,
      requiresCartReview: !!group,
      ...restored,
      ...resumed,
      ...(draftUnavailable ? { draftUnavailable } : {}),
      onDiscardDrafts() {
        void live.discardDrafts().catch(() => {});
      },
      onClose: close,
      onAppliedClose: openNativeCart,
      onSelectGroup(id) {
        const selection = live.selectionFor(id);
        if (!selection) return;
        void retryInitialization(async (signal) => {
          await live.discardDrafts();
          await show(selection, signal);
        });
      },
    });
    record = {
      frame,
      live,
      ...(restored
        ? {
            // The theme may have changed the cart without a reload since the Designer was last shown (#397).
            async reopen(signal: AbortSignal) {
              const observed = await live.observe(signal);
              if (input.line) await lineGroup(input.line, live, observed, signal);
              await followCart(observed);
            },
          }
        : {}),
    };
    if (active && active !== record) discard(active);
    active = record;
    movedOn = !!lineDesign && (!group || desiredGroupKey(group, false, false) !== lineDesign);
    editable = true;
  }
  async function retryInitialization(work: (signal: AbortSignal) => Promise<void>) {
    pendingRead?.abort();
    pendingModal?.destroy();
    const reading = new AbortController();
    pendingRead = reading;
    const signal = AbortSignal.any([reading.signal, lifetime.signal]);
    const open = () => {
      const modal = createDesignerModal({
        locale: input.locale,
        onCancel: () => {
          reading.abort();
          selectionGeneration++;
          modal.destroy();
          close();
        },
        onRetry: () => {
          modal.destroy();
          void retryInitialization(work);
        },
      });
      pendingModal = modal;
      return modal;
    };
    let pending = open();
    if (active) discard(active);
    // After a language switch inside an earlier frame the buyer's language may not be loaded here yet. The loader
    // shows at once, so Retry never leaves a blank gap, and is handed to one in that language once it has loaded.
    if (!designerLanguageReady(input.locale)) {
      await prepareDesignerLanguage(input.locale);
      if (signal.aborted || pendingModal !== pending) return;
      const previous = pending;
      pending = open();
      previous.destroy();
    }
    try {
      await work(signal);
      pending.destroy();
    } catch (error) {
      if (!signal.aborted) pending.failed(error);
      else pending.destroy();
    }
  }
  /**
   * The design of the cart line the buyer chose, never another one. The cart can have changed in another tab: the page
   * then loads again, so its rows and their links are the cart's own.
   */
  async function lineGroup(
    line: string,
    live: DesignerRecord['live'],
    observed: CartObservation,
    signal?: AbortSignal,
  ) {
    const group = await live.designOf(line, observed, signal);
    return group === null ? reloadPage(signal) : group;
  }
  function reloadPage(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (current()) location.reload();
    return new Promise<never>(() => {});
  }
  /** The design the buyer asked for. */
  async function ownedGroup(probe: DesignerRecord['live'], signal?: AbortSignal) {
    const observed = await probe.observe(signal);
    const { groups, cart, items } = observed;
    const group = input.line
      ? await lineGroup(input.line, probe, observed, signal)
      : (groups.find((group) => group.productId === input.source.productId) ?? groups[0]);
    if (!group) {
      // Only the page still shows them.
      if (!cart.customized.length) return reloadPage(signal);
      const asked = cart.customized.filter(({ properties }) => !input.line || properties[LINE] === input.line);
      const gone = asked.every(({ key }) => items?.find((item) => item.key === key)?.state === 'gone');
      throw designerRefusal(gone ? 'ITEM_GONE' : 'OTHER_SESSION');
    }
    if (input.line) lineDesign = desiredGroupKey(group, false, false);
    return group;
  }
  async function showOwned(signal = lifetime.signal) {
    if (!current() || signal.aborted) return;
    const generation = selectionGeneration;
    const probe = createLiveDesignerPorts({ ...input, productId: input.source.productId });
    const group = await ownedGroup(probe, signal);
    if (!current() || generation !== selectionGeneration) return;
    await show(group, signal);
  }
  // A visible editable Designer is about to need a session (upload, draft, quote). Cart repair
  // never warms one: a fresh session must not look like ownership of earlier accepted sets.
  let sessionWarmed = false;
  function warmSession() {
    if (sessionWarmed || initiallyHidden || input.repair || !editable || !current()) return;
    sessionWarmed = true;
    void api.warmSession();
  }
  if (input.repair) await showOwned();
  else await show();
  warmSession();
  return {
    get ready() {
      return !preparationFailed && active?.frame.initialized === true;
    },
    async open() {
      if (preparationFailed || movedOn) return false;
      initiallyHidden = false;
      const record = active;
      if (!record) return false;
      if (record.reopen) {
        try {
          await record.reopen(AbortSignal.any([lifetime.signal, AbortSignal.timeout(REOPEN_CART_READ_MS)]));
        } catch {
          /* Shown as it was: preparing its review compares the cart line again. */
        }
        if (!current() || active !== record) return false;
      }
      if (!record.frame.open()) return false;
      warmSession();
      return true;
    },
    destroy() {
      destroyed = true;
      lifetime.abort();
      pendingRead?.abort();
      pendingModal?.destroy();
      if (active) discard(active);
    },
  };
}
