import type { ProductPageSelection } from '../../../../frontend/designer/src/model';
import type { BuyerConfig, DesiredGroup } from '../buyer';
import { cartReadRepair, createBuyerApi } from '../buyer';
import { leaveDesigner } from './back-entry';
import { createDesignerFrame } from './frame-host';
import { desiredGroupKey, restorableDesign } from './group-key';
import { createLiveDesignerPorts } from './live-ports';
import { createDesignerModal, designerLanguageReady, prepareDesignerLanguage } from './modal';
import { buildBuyerDesigner } from './published';
import { keepsCartLine, type RepairState, repairOffers } from './repair-state';

type DesignerRecord = {
  frame: ReturnType<typeof createDesignerFrame>;
  live: ReturnType<typeof createLiveDesignerPorts>;
  /** A design opened from its cart line re-reads that line before it is shown again (#397). */
  reopen?(signal: AbortSignal): Promise<void>;
};
// Like the first opening's loading limit: a reopening never waits longer for the cart.
const REOPEN_CART_READ_MS = 10_000;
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
  /** What a new design opens on: the page's publication, or the newer one Retry found. */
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
  async function show(
    group?: DesiredGroup,
    reset = false,
    targetProduct = input.source.productId,
    signal = lifetime.signal,
    /** Retry after a republish: whether the design was saved for this publication, or cannot be used there. */
    carried?: boolean,
  ) {
    const generation = ++selectionGeneration;
    if (!current()) return;
    // The buyer may have switched language inside an earlier frame (a stored choice): the host's own copy
    // (loading, retry, the frame's title) needs that language too, which may not be loaded here yet.
    await prepareDesignerLanguage(input.locale);
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    let source = newDesignSource;
    let configRead = true;
    // What the repair view was last asked to show. Its offered actions also decide what Start does.
    let repairState: RepairState | undefined;
    if (group || reset) {
      try {
        const currentSource = await api.config(signal, group?.productId ?? targetProduct);
        source = currentSource;
      } catch {
        configRead = false;
      }
    }
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    const options = {
      locale: input.locale,
      storeName: input.storeName,
      unavailableVariantIds:
        !input.repair && !group && source.productId === input.source.productId
          ? input.unavailableVariantIds
          : undefined,
    };
    let mapped: ReturnType<typeof buildBuyerDesigner> | undefined;
    try {
      if (configRead) mapped = buildBuyerDesigner(source, options);
    } catch {
      /* The current configuration cannot be shown: only repair is offered. */
    }
    // Only a design opened from the cart has its own cart line to remove or reopen.
    function forSelection(state: RepairState): RepairState {
      if (group) return state;
      if (state.cause === 'cart-changed')
        return { cause: 'review-required', canStart: true, canRemoveGroup: false, canRemoveAll: true };
      if (state.cause === 'review-required' || state.cause === 'product-changed')
        return { ...state, canRemoveGroup: false };
      return state;
    }
    let record: DesignerRecord;
    const refreshedPreviews = new Set<string>();
    const sameDesign = (candidate: DesiredGroup) =>
      !!group && desiredGroupKey(candidate, false, false) === desiredGroupKey(group, false, false);
    const live = createLiveDesignerPorts({
      ...input,
      source,
      productId: source.productId,
      onNeedsReview(state, request) {
        if (request?.signal.aborted) return;
        repairState = forSelection(state);
        record.frame.repair(repairState, request);
      },
      onPriceRefresh(next, request) {
        record.frame.prices(buildBuyerDesigner(next, options).config, next.wording, request);
      },
      onReview(quote, request) {
        record.frame.review(quote, request);
      },
    });
    let restored:
      | {
          initialDesign: ReturnType<ReturnType<typeof buildBuyerDesigner>['restore']>;
          initialBaseline: ReturnType<ReturnType<typeof buildBuyerDesigner>['restore']>;
          initialArtworks: Awaited<ReturnType<typeof live.restoreArtwork>>;
          cartDesigns: Awaited<ReturnType<typeof live.cartDesigns>>;
        }
      | undefined;
    let repair = !mapped;
    let original: DesiredGroup | undefined;
    // Why the cart could not be read again before its line was found; it decides the repair view (#1196).
    let readError: unknown;
    if (group) {
      try {
        const observed = await live.observe(signal).catch((error: unknown) => {
          readError = error;
          throw error;
        });
        const exact = observed.groups.filter(sameDesign);
        if (exact.length !== 1 || !exact[0]) throw new Error('Cart selection changed');
        original = exact[0];
        const retained = reset ? null : await live.restoreSaved(original, signal);
        if (!mapped) throw new Error('Current configuration unavailable');
        if (retained && ['choice-unavailable', 'configuration-unavailable'].includes(retained.compatibility))
          throw new Error('Saved choices require review');
        const id = reset ? crypto.randomUUID() : (retained?.id ?? crypto.randomUUID());
        const initialDesign = reset
          ? {
              id,
              prints: [],
              quantities: {},
              variants: [],
              ...(mapped.config.productionOptions?.length
                ? {
                    options: mapped.config.productionOptions.flatMap((option) => {
                      const first = option.values[0];
                      return first ? [{ optionId: option.id, valueId: first.id }] : [];
                    }),
                  }
                : {}),
            }
          : mapped.restore(restorableDesign(original, retained?.value, retained?.cartQuantitiesChanged === true), id);
        live.registerDesign(initialDesign.id, original);
        restored = {
          initialDesign,
          initialBaseline: mapped.restore(original, id),
          initialArtworks: reset ? [] : await live.restoreArtwork(retained?.value ?? original, signal),
          cartDesigns: await live.cartDesigns(observed, original),
        };
      } catch {
        repair = true;
      }
    }
    // An unfinished new design from an earlier page load, another tab or a browser restart (#347).
    let resumed:
      | {
          resumeDraft: ReturnType<ReturnType<typeof buildBuyerDesigner>['restore']>;
          initialArtworks: Awaited<ReturnType<typeof live.restoreArtwork>>;
        }
      | undefined;
    let draftUnavailable = carried === false;
    // After a refused carry only its notice is shown, never another tab's draft in its place.
    if (!group && !reset && mapped && carried !== false) {
      // Reading it uses the buyer session, so it waits for the buyer to open the Designer.
      if (initiallyHidden && live.hasLatestDraft()) return;
      if (!initiallyHidden)
        try {
          const draft = await live.restoreLatest(signal);
          if (draft && ['choice-unavailable', 'configuration-unavailable'].includes(draft.compatibility)) {
            // Its choices are no longer offered: it is discarded, and the clean Designer says why (owner decision).
            await live.discardDrafts();
            draftUnavailable = true;
          } else if (
            draft &&
            (draft.value.design.placements.length > 0 || draft.value.variants.some((variant) => variant.quantity > 0))
          )
            resumed = {
              resumeDraft: mapped.restore(draft.value, draft.id),
              initialArtworks: await live.restoreArtwork(draft.value, signal),
            };
        } catch (error) {
          // A draft that cannot be read now is not offered and the Designer starts clean, but the design the buyer
          // asked to keep is: the loader offers another try.
          if (carried) throw error;
        }
      if (carried && !resumed) draftUnavailable = true;
    }
    /**
     * The cart may have changed natively under this Designer (#341, #397): the edit now replaces its line as it is, and
     * the designs to choose from are the ones there now, also when the line of this one has gone.
     */
    async function followCart(observed: Awaited<ReturnType<typeof live.observe>>) {
      if (!restored || !mapped || !original) return;
      const [line, ...more] = observed.groups.filter(sameDesign);
      if (line && !more.length && desiredGroupKey(line) !== desiredGroupKey(original)) {
        original = line;
        live.registerDesign(restored.initialDesign.id, original);
        // Quantities the buyer did not edit follow the cart, so Update cart cannot revert it.
        record.frame.cartLine(mapped.restore(original, restored.initialDesign.id));
      }
      record.frame.cartDesigns(await live.cartDesigns(observed, original));
    }
    let canRemoveAll = !!original;
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    // Background preparation is only for a complete, brand-new product. A
    // repair path may read owned cart custody and must wait for the user.
    if (initiallyHidden && repair) return;
    if (repair && !original) {
      try {
        canRemoveAll = (await live.readCart()).customized.length > 0;
      } catch {
        /* Unknown cart contents confer no removal affordance. */
      }
    }
    if (!current() || signal.aborted || generation !== selectionGeneration) return;
    if (repair)
      repairState = original
        ? { cause: 'review-required', canStart: !!mapped, canRemoveGroup: true, canRemoveAll }
        : cartReadRepair(readError, canRemoveAll);
    const modal = openingModal;
    openingModal = undefined;
    const frame = createDesignerFrame({
      modal,
      initiallyHidden,
      ...(input.productPageSelection ? { productPageSelection: input.productPageSelection } : {}),
      ...(mapped ? { config: mapped.config } : {}),
      title: mapped ? source.title : undefined,
      onInitializationRetry: () => retryInitialization((signal) => show(group, reset, targetProduct, signal)),
      ...(repairState ? { repair: repairState } : {}),
      async onRepair(action) {
        if (action === 'retry') {
          if (repair) {
            discard(record);
            active = undefined;
            await show(group);
            return;
          }
          const latest = await api.config(lifetime.signal, source.productId);
          const observed = await live.observe();
          const target = group ? observed.groups.filter(sameDesign) : [];
          const targetAvailable = !group || target.length > 0;
          const changed = latest.revisionId !== source.revisionId || latest.contentHash !== source.contentHash;
          if (changed || !targetAvailable) {
            let canStart = true;
            try {
              buildBuyerDesigner(latest, options);
            } catch {
              canStart = false;
            }
            if (changed && canStart && targetAvailable) {
              // The open Designer belongs to the older publication: continue the saved design on the current one.
              const carried = await live.carryDraft(latest, target[0]);
              if (!current() || active !== record) return;
              if (!group) newDesignSource = latest;
              await retryInitialization((signal) => show(group, false, latest.productId, signal, carried));
              return;
            }
            repairState = {
              cause: 'review-required',
              canStart,
              canRemoveGroup: !!group && targetAvailable,
              canRemoveAll: observed.cart.customized.length > 0,
            };
            record.frame.repair(repairState);
            throw new Error('Explicit customization review required');
          }
          await followCart(observed);
          repairState = undefined;
          record.frame.repair();
          return;
        }
        if (action === 'start') {
          const state = repairState;
          // Only an offered Start or Reopen proceeds. A design whose own cart line is there but was not restored
          // cannot be started over in its place.
          if (!state || !repairOffers(state, 'start') || (group && !original && keepsCartLine(state)))
            throw new Error('Current customization unavailable');
          // A cart line changed natively under the Designer still holds this design: reopen it from the cart.
          const changed =
            group && state.cause === 'cart-changed' ? (await live.observe()).groups.filter(sameDesign) : [];
          await live.discardDrafts();
          discard(record);
          active = undefined;
          if (changed.length === 1 && changed[0]) await show(changed[0], false, changed[0].productId);
          else await show(keepsCartLine(state) ? (original ?? group) : undefined, true, source.productId);
          return;
        }
        if (action === 'remove-group') {
          const target = original ?? group;
          if (!target) throw new Error('Owned customization unavailable');
          return live.prepareRemoval(target);
        }
        if (action === 'remove-all') return live.prepareRemoval();
        if (action === 'cart') {
          openNativeCart();
          return;
        }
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
          await show(selection, false, selection.productId, signal);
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
    editable = !repair;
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
    } catch {
      if (!signal.aborted) pending.failed();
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
    observed: Awaited<ReturnType<DesignerRecord['live']['observe']>>,
    signal?: AbortSignal,
  ) {
    const group = await live.designOf(line, observed, signal);
    if (group !== null) return group;
    signal?.throwIfAborted();
    if (current()) location.reload();
    return new Promise<never>(() => {});
  }
  /** The design the buyer asked for. */
  async function ownedGroup(probe: DesignerRecord['live'], signal?: AbortSignal) {
    const observed = await probe.observe(signal);
    const group = input.line
      ? await lineGroup(input.line, probe, observed, signal)
      : (observed.groups.find((group) => group.productId === input.source.productId) ?? observed.groups[0]);
    if (!group) throw new Error('Customized cart group unavailable');
    if (input.line) lineDesign = desiredGroupKey(group, false, false);
    return group;
  }
  async function showOwned(signal = lifetime.signal) {
    if (!current() || signal.aborted) return;
    const generation = selectionGeneration;
    const probe = createLiveDesignerPorts({ ...input, productId: input.source.productId });
    try {
      const group = await ownedGroup(probe, signal);
      if (!current() || generation !== selectionGeneration) return;
      await show(group, false, group.productId, signal);
    } catch (error) {
      // No owned choices are disclosed. Only an explicit journalled removal of observed customization is available,
      // and lines an earlier session accepted can be kept as they are (#340).
      if (!current() || signal.aborted || generation !== selectionGeneration) return;
      let canRemoveAll = false;
      try {
        canRemoveAll = (await probe.readCart()).customized.length > 0;
      } catch {
        /* Unknown cart contents. */
      }
      if (!current() || generation !== selectionGeneration) return;
      const modal = openingModal;
      openingModal = undefined;
      const frame = createDesignerFrame({
        modal,
        onInitializationRetry: () => retryInitialization(showOwned),
        title: input.source.title,
        ports: probe.ports,
        locale: input.locale,
        repair: cartReadRepair(error, canRemoveAll),
        onClose: close,
        async onRepair(action) {
          if (action === 'cart') {
            openNativeCart();
            return;
          }
          if (action === 'retry') {
            const group = await ownedGroup(probe);
            discard(record);
            active = undefined;
            await show(group);
            return;
          }
          if (action === 'remove-all') return probe.prepareRemoval();
          if (action !== 'confirm') throw new Error('Owned customization unavailable');
          await probe.confirmRemoval();
          frame.destroy();
          active = undefined;
          close();
          openNativeCart();
        },
      });
      const record = { frame, live: probe };
      active = record;
    }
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
