import {
  MerchantDraftSchema,
  MerchantPreferencesViewSchema,
  MethodCatalogViewSchema,
  type PlacementProduct,
  type VersionedMethodConfiguration,
} from '@insignia/contracts';
import { calibratedDimensions } from '@insignia/visualizer/geometry';
import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { AdminNotFound } from '../components/AdminNotFound';
import { launchCustomerPreview } from '../placement/placement-customer-preview.mts';
import { useAdminLocale, withAdminLocale } from '../shared/admin-i18n';
import { useAdminPageReady } from '../shared/admin-page-ready';
import { authenticatedJson, isShopifyBusy, isUnansweredRequest } from '../shared/admin-request';
import type { ConfigView } from '../shared/admin-view';
import { sessionStore } from '../shared/browser-storage';
import {
  type ConfigRejection,
  configRejectionFrom,
  configRejectionNeedsReload,
  configRejectionText,
  configRejectionTone,
  freeProductTakenText,
} from '../shared/config-rejection';
import { chooseFreeProduct } from '../shared/free-product-choice';
import { initialRemoteReadState, remoteReadReducer } from '../shared/remote-read-state';
import { scrollInPage } from '../shared/scroll-in-page.ts';
import { storePreparingNoticeText, useStorePreparingUntil } from '../shared/store-preparing';
import { useMonthlyBilling } from '../shared/use-monthly-billing.js';
import { LegacyVariantPhotoError } from './legacy-variant-photos';
import { createLibraryMethod } from './method-catalog-transport';
import {
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationSettledFailure,
  publicationNotice,
} from './publication-state';
import { PlacementEditor, type ProductEditorAdapter, type ProductPublicationResult } from './SelectedProductEditor';
import {
  applyMethodImport,
  bindNewProductCells,
  canonicalBindingPrices,
  currentProductMethodReviews,
  overrideProductPrice,
  type ProductMethodBindings,
  reviewProductMethod,
} from './selected-product-bindings';
import {
  createSelectedProductClient,
  SelectedProductPublicationBlocked,
  SelectedProductPublicationInProgress,
  SelectedProductReviewChanged,
} from './selected-product-client';
import { createSelectedProductCopyPorts } from './selected-product-copy';
import { createSelectedProductMedia } from './selected-product-media';
import { IDLE_POLL_MS } from './selected-product-polling';
import type { PlacementPublicationIssue } from './selected-product-publication';
import { selectedProductFromConfig, UnsupportedHistoricalPricingError } from './selected-product-view';

/** `rejected`: the server refused the write and nothing is pending, so the merchant fixes the edit and saves anew. */
type Remote = 'idle' | 'pending' | 'failed' | 'conflict' | { kind: 'rejected'; rejection: ConfigRejection };
type Client = ReturnType<typeof createSelectedProductClient>;
type Media = ReturnType<typeof createSelectedProductMedia>;
/** A publish request that ended without an answer (client deadline or lost response) may still be
 * running on the server, which stops at the staff session's expiry. Follow it this long before
 * offering to continue the original request (#436). */
const PUBLICATION_FOLLOW_MS = 45_000;
const PUBLICATION_POLL_MS = 5_000;
/** #713: the Shopify save bar focuses the app frame and then relays its Save click as a separate event, so a
 * status check started at once on `focus` raced the save it preceded. The check waits this long and is
 * skipped when a write (or reload) began meanwhile: that write reads the product back itself. */
const FOCUS_CHECK_DELAY_MS = 500;
function SelectedProductContainer({
  productId,
  monthlyBilling = false,
}: {
  productId: string;
  monthlyBilling?: boolean;
}) {
  const billing = useMonthlyBilling(monthlyBilling);
  const { t, formatLocale } = useAdminLocale();
  const [initial, setInitial] = useState<PlacementProduct | null>(null);
  const [view, setView] = useState<ConfigView | null>(null);
  /** How the editor's load ended; the product itself stays in `initial` and `view`. */
  const [productRead, observeProduct] = useReducer(remoteReadReducer<true>, undefined, initialRemoteReadState<true>);
  const failed = productRead.phase !== 'loading' && productRead.phase !== 'ready';
  const [historicalReview, setHistoricalReview] = useState<'pricing' | 'appearance' | null>(null);
  const [remote, setRemote] = useState<Remote>('idle');
  /** Choosing this product for Free from the editor's Free refusal. */
  const [freeChoice, setFreeChoice] = useState<'idle' | 'saving' | 'chosen' | 'changed' | 'owner' | 'failed'>('idle');
  const freeChoiceBusy = useRef(false);
  const freeChosenNotice = useRef<HTMLDivElement>(null);
  /** The banner that explains a refused save or publish; the merchant may be looking at the canvas, far below it. */
  const refusalNotice = useRef<HTMLDivElement>(null);
  /** The Free choice last read from Billing, kept while Billing is read again so the refusal's actions stay put. */
  const knownFreeProduct = useRef<string | null | undefined>(undefined);
  /** Whether the Free choice the page last read is marked deleted in Shopify (#945). */
  const knownFreeProductDeleted = useRef(false);
  /** The current plan, not a pending one, is Free (the same test the Billing reader uses). */
  const currentPlanFree = useRef(false);
  /** The active revision this editor last saw for its product; a new one on Free means a publish took Free. */
  const seenActiveRevision = useRef<{ productId: string; revision: string | null } | null>(null);
  /** The Billing view read before a publish that took Free: its Free choice is out of date until read again. */
  const staleBilling = useRef<object | null>(null);
  const billingAfterPublish = useRef(false);
  /** The last choice came from the not-chosen notice of a published product, not from a publish refusal. */
  const chosenFromNotice = useRef(false);
  const [followUntil, setFollowUntil] = useState(0);
  useEffect(() => {
    if (!followUntil) return;
    const timer = setTimeout(() => setFollowUntil(0), Math.max(0, followUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [followUntil]);
  /** An unresolved write (`remote` is pending while custody is held), a followed unanswered publish, or a publication
   * the server is still carrying out: these settle on the server, so they are read often. Everything else (another
   * session's save or publication, product, shop or permission changes) is noticed by the slow idle read. */
  const following =
    remote === 'pending' ||
    followUntil > 0 ||
    (!!view?.config && isMerchantPublicationContinuing(view.config.publication.state));
  /** One status read at a time for the editor's life, across effect runs (a poll-rate change must not overlap). */
  const inspecting = useRef(false);
  /** #656: a publish settled from the server's answer asks for one status read at once, which refreshes the
   * metadata that answer did not carry. It is the ordinary status read, so a write started meanwhile discards it. */
  const [statusCheck, requestStatusCheck] = useState(0);
  const checkedStatus = useRef(0);
  /** A requested status read that found another read in flight runs once that read ends: the read in flight may
   * have started before the publish, so a write overtook it and it is discarded. */
  const statusCheckWaiting = useRef(false);
  const [settled, setSettled] = useState<PlacementProduct | undefined>();
  /** The draft the current publish's own save stored, when that publish is then refused. */
  const publishSaved = useRef<PlacementProduct | null>(null);
  const [adopted, setAdopted] = useState(false);
  const [, renderMetadata] = useState(0);
  const client = useRef<Client | null>(null);
  const media = useRef<Media | null>(null);
  const bindings = useRef<ProductMethodBindings>({});
  const currentProduct = useRef<PlacementProduct | null>(null);
  const records = useRef<VersionedMethodConfiguration[]>([]);
  const currency = useRef<string | null>(null);
  /** The catalogue's write authority, sent with an editor-created library method. */
  const methodAuthority = useRef('');
  const canEdit = useRef(false);
  const selectionScope = useRef('');
  const requestVersion = useRef(0);
  const activity = useRef(0);
  const copyPorts = useMemo(() => {
    try {
      return typeof window === 'undefined'
        ? null
        : createSelectedProductCopyPorts({ storage: sessionStore(), request: authorizedRequest });
    } catch {
      return null;
    }
  }, [productId]);
  useAdminPageReady(initial !== null || failed);
  useEffect(() => {
    void load();
    return () => {
      requestVersion.current++;
      client.current?.dispose();
      media.current?.dispose();
    };
  }, [productId]);
  useEffect(() => {
    async function inspect(requested = false) {
      const owned = client.current;
      // #713: no status read starts while a write (a save, or a publish and its save) is in flight. Its observation
      // could predate the write's own result, so it was never adopted, and it competed with the write for the
      // network; the Shopify save bar fires `focus` just before its Save click (FOCUS_CHECK_DELAY_MS). A session
      // lost meanwhile is still noticed: the write's own 401/403 disposes the client, which clears private state
      // (`onDenied`).
      if (owned && inspecting.current && requested) statusCheckWaiting.current = true;
      if (!owned || inspecting.current || owned.isBusy()) return;
      inspecting.current = true;
      statusCheckWaiting.current = false;
      const version = requestVersion.current,
        started = activity.current;
      try {
        const fresh = await owned.peek();
        if (
          !fresh ||
          version !== requestVersion.current ||
          started !== activity.current ||
          owned.isBusy() ||
          owned.isUnverified()
        )
          return;
        const publishing = owned.hasPendingPublication();
        if (!owned.adoptObservation(fresh)) {
          // An unconfirmed create or save may itself have made this version: only Retry can tell.
          if (!owned.hasPending() || owned.hasPendingPublication()) setRemote('conflict');
          return;
        }
        if (publishing && !owned.hasPending()) {
          // The followed publication settled: adopt the server's confirmed draft, as a direct answer would.
          await observe(fresh);
          if (version !== requestVersion.current || started !== activity.current) return;
          setFollowUntil(0);
          setRemote(fresh.config?.publication.state === 'FAILED' ? 'failed' : 'idle');
          return;
        }
        // Publication/readiness metadata can advance without replacing the local authoring draft or CAS base.
        setView((previous) =>
          previous?.config && fresh.config
            ? {
                ...previous,
                product: fresh.product,
                storePreparingUntil: fresh.storePreparingUntil,
                config: {
                  ...previous.config,
                  publication: fresh.config.publication,
                  publishedSetup: fresh.config.publishedSetup,
                  publishEligibility: fresh.config.publishEligibility,
                  currentShopCurrency: fresh.config.currentShopCurrency,
                },
              }
            : previous,
        );
        const reviewed = currentProductMethodReviews(bindings.current, records.current);
        if (reviewed !== bindings.current) updateBindings(reviewed);
        if (!owned.hasPending())
          setRemote((previous) =>
            previous === 'pending' ? (fresh.config?.publication.state === 'FAILED' ? 'failed' : 'idle') : previous,
          );
      } catch {
        /* The request boundary removes private state on authorization loss. Transient reads preserve edits. */
      } finally {
        inspecting.current = false;
        // Not for another product or editor: a reload or a lost session changes the request version.
        if (statusCheckWaiting.current && version === requestVersion.current) void inspect(true);
      }
    }
    const timer = setInterval(
      () => {
        if (document.visibilityState === 'visible') void inspect();
      },
      following ? PUBLICATION_POLL_MS : IDLE_POLL_MS,
    );
    // A background tab skips the interval; check at once when it becomes visible again.
    const visible = () => {
      if (document.visibilityState === 'visible') void inspect();
    };
    let focusCheck: ReturnType<typeof setTimeout> | undefined;
    const focused = () => {
      const started = activity.current;
      clearTimeout(focusCheck);
      focusCheck = setTimeout(() => {
        if (started === activity.current) void inspect();
      }, FOCUS_CHECK_DELAY_MS);
    };
    window.addEventListener('focus', focused);
    document.addEventListener('visibilitychange', visible);
    if (statusCheck !== checkedStatus.current) {
      checkedStatus.current = statusCheck;
      void inspect(true);
    }
    return () => {
      clearInterval(timer);
      clearTimeout(focusCheck);
      window.removeEventListener('focus', focused);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [productId, following, statusCheck]);
  function denied() {
    requestVersion.current++;
    activity.current++;
    client.current?.dispose();
    client.current = null;
    media.current?.dispose();
    media.current = null;
    bindings.current = {};
    records.current = [];
    methodAuthority.current = '';
    currentProduct.current = null;
    canEdit.current = false;
    setInitial(null);
    setSettled(undefined);
    setView(null);
    observeProduct({ type: 'access-revoked', request: requestVersion.current, status: 403, message: '' });
    setRemote('failed');
  }
  async function authorizedRequest(path: string, init?: RequestInit): Promise<unknown> {
    const version = requestVersion.current;
    try {
      const value = await authenticatedJson<unknown>(path, init);
      if (version !== requestVersion.current) throw new DOMException('Product context changed', 'AbortError');
      return value;
    } catch (error) {
      if (
        version === requestVersion.current &&
        error &&
        typeof error === 'object' &&
        'status' in error &&
        (error.status === 401 || error.status === 403)
      ) {
        client.current?.dispose(true);
        denied();
      }
      throw error;
    }
  }
  function updateBindings(next: ProductMethodBindings) {
    bindings.current = next;
    renderMetadata((value) => value + 1);
  }
  async function hydrate(value: ConfigView, target: Media = media.current!) {
    const product = selectedProductFromConfig(value);
    await target.hydrate(product.images);
    return target.display(product);
  }
  async function observe(value: ConfigView) {
    const version = requestVersion.current;
    if (!media.current) throw new Error('Product context unavailable');
    const product = await hydrate(value);
    if (version !== requestVersion.current) throw new Error('Product context changed');
    const parsedDraft = MerchantDraftSchema.safeParse(value.config?.draft);
    bindings.current = parsedDraft.success ? (parsedDraft.data.selectedSetup?.methodBindings ?? {}) : {};
    currentProduct.current = product;
    setView(value);
    setSettled(product);
    renderMetadata((count) => count + 1);
    return product;
  }
  async function load() {
    const version = ++requestVersion.current;
    activity.current++;
    client.current?.dispose();
    observeProduct({ type: 'read-started', request: version });
    setHistoricalReview(null);
    let ownedMedia: Media | null = null;
    try {
      if (!copyPorts) throw new Error('Pending write custody unavailable');
      const observed: { current: ReturnType<typeof MerchantPreferencesViewSchema.parse> | null } = { current: null };
      const ownedClient = createSelectedProductClient({
        productId,
        storage: sessionStore(),
        onDenied: () => {
          if (version === requestVersion.current) denied();
        },
        // A status read or a refused write can observe edit permission change; the editor follows it.
        onEditPermission: (value) => {
          if (version !== requestVersion.current) return;
          canEdit.current = value;
          renderMetadata((count) => count + 1);
        },
        request: async (path, init, resendValidityMs) => {
          const value = await authenticatedJson<unknown>(path, init, false, resendValidityMs);
          if (path === '/api/admin/preferences') observed.current = MerchantPreferencesViewSchema.parse(value);
          return value;
        },
      });
      const value = await ownedClient.load().catch((error: unknown) => {
        // Only the product read says the shop does not have this product; a later 404 is an ordinary failure.
        if (error && typeof error === 'object' && 'status' in error && error.status === 404)
          observeProduct({ type: 'read-failed', request: version, status: 404, message: '' });
        throw error;
      });
      if (version !== requestVersion.current) return;
      const prefs = observed.current;
      if (!prefs) throw new Error('Product authority unavailable');
      const catalogue = MethodCatalogViewSchema.parse(await authenticatedJson('/api/admin/methods?view=catalog'));
      if (version !== requestVersion.current) return;
      if (!catalogue.currency || !['USD', 'EUR'].includes(catalogue.currency))
        throw new Error('Shop currency unavailable');
      if (catalogue.shop !== prefs.shop || catalogue.authority !== prefs.authority)
        throw new Error('Product authority changed while loading');
      if (value.config?.currentShopCurrency && value.config.currentShopCurrency !== catalogue.currency)
        throw new Error('Shop currency changed while loading');
      ownedMedia = createSelectedProductMedia(productId, prefs.authority, { request: authorizedRequest });
      const product = await hydrate(value, ownedMedia);
      if (version !== requestVersion.current) {
        ownedMedia.dispose();
        return;
      }
      media.current?.dispose();
      media.current = ownedMedia;
      ownedMedia = null;
      client.current = ownedClient;
      canEdit.current = prefs.canEdit === true;
      selectionScope.current = `${prefs.shop}:${prefs.authority}`;
      currency.current = catalogue.currency;
      records.current = catalogue.methods;
      methodAuthority.current = catalogue.authority ?? '';
      const parsedDraft = MerchantDraftSchema.safeParse(value.config?.draft);
      bindings.current = currentProductMethodReviews(
        parsedDraft.success ? (parsedDraft.data.selectedSetup?.methodBindings ?? {}) : {},
        catalogue.methods,
      );
      currentProduct.current = product;
      setView(value);
      setInitial(product);
      setSettled(undefined);
      setAdopted(false);
      setRemote(ownedClient.hasPending() ? 'pending' : 'idle');
      observeProduct({ type: 'read-succeeded', request: version, value: true });
    } catch (error) {
      if (version === requestVersion.current) {
        setHistoricalReview(
          error instanceof UnsupportedHistoricalPricingError
            ? 'pricing'
            : error instanceof LegacyVariantPhotoError
              ? 'appearance'
              : null,
        );
        observeProduct({ type: 'read-failed', request: version, status: undefined, message: '' });
      }
    } finally {
      ownedMedia?.dispose();
    }
  }
  const publication = useMemo(() => {
    if (!view || !initial) return null;
    const revision = Number(view.config?.draftVersion ?? '0');
    if (!Number.isSafeInteger(revision)) return null;
    return {
      version: 1 as const,
      draft: settled ?? initial,
      published: view.config?.publishedSetup ? media.current!.display(view.config.publishedSetup.product) : null,
      revision,
    };
  }, [view, initial, settled]);
  const storedCurrency = view?.config ? MerchantDraftSchema.parse(view.config.draft).shopCurrency : currency.current;
  const currencyReview = !!view?.config && storedCurrency !== currency.current && !adopted;
  const usedMethods = new Set(
    currentProduct.current?.views.flatMap((entry) => entry.placements.flatMap((placement) => placement.methodIds)) ??
      [],
  );
  const reviews = Object.entries(bindings.current)
    .filter(([id, binding]) => usedMethods.has(id) && binding.review?.decision === 'pending')
    .map(([id]) => ({
      methodId: id,
      name: currentProduct.current?.methods.find((method) => method.id === id)?.name ?? id,
    }));
  const publicationProgressing = followUntil > 0 && !!client.current?.hasPendingPublication();
  const publicationNeedsReview = !!view?.config && isMerchantPublicationOperatorBlocked(view.config.publication.state);
  const rejected = typeof remote === 'object' ? remote.rejection : null;
  // A new store's wait (spec §6.2), said before a publish; a refused publish already says it in its own banner.
  const storePreparing = useStorePreparingUntil(view?.storePreparingUntil);
  const state = view?.config?.publication.state;
  // A current support refusal takes precedence over the older advice to publish again.
  const notice =
    state && !(state === 'ABANDONED_RESTORED' && rejected?.code === 'PUBLICATION_ANCHOR_CONFLICT')
      ? publicationNotice(state)
      : null;
  /** The existing review states stay in the write-state banner; a state with its own notice does not. */
  const reviewInBanner = publicationNeedsReview && !notice;
  const eligibility = view?.config?.publishEligibility;
  /** Free's one live product is held by another product: the refused publish (422), or the publish the saved view
   * made ineligible (adapter.publish turns that into the same rejection). It has its own banner, with its ways out. */
  const freeProductTaken = !reviewInBanner && rejected?.code === 'FREE_PRODUCT_TAKEN';
  /** The refusal a banner is explaining: a review state in the write-state banner says something else instead. */
  const refusalShown = reviewInBanner ? null : rejected;
  const productNumber = /^gid:\/\/shopify\/Product\/([1-9][0-9]*)$/.exec(productId)?.[1];
  // A publish accepted on Free records this product as the Free choice in its own transaction (§6.6), whatever the
  // slot held before (a live holder refuses the publish). Its answer says nothing about Free, so the editor takes this
  // product as the Free product at once and reads Billing again to confirm it; the earlier read is set aside.
  const activeRevision = view ? (view.config?.publication.activeRevisionId ?? null) : undefined;
  if (activeRevision !== undefined) {
    const seen = seenActiveRevision.current;
    if (
      seen?.productId === productId &&
      activeRevision !== null &&
      activeRevision !== seen.revision &&
      currentPlanFree.current &&
      knownFreeProduct.current !== undefined &&
      productNumber
    ) {
      knownFreeProduct.current = productNumber;
      knownFreeProductDeleted.current = false;
      staleBilling.current = billing.view;
      billingAfterPublish.current = true;
    }
    seenActiveRevision.current = { productId, revision: activeRevision };
  }
  if (billing.view && billing.view !== staleBilling.current) {
    staleBilling.current = null;
    knownFreeProduct.current = billing.view.freeProductId;
    knownFreeProductDeleted.current = billing.view.freeProductDeleted === true;
    currentPlanFree.current = billing.view.plan?.monthlyAmount === '0.00';
  }
  /** The Free choice the page last read (Billing, store owner on Free), sent as the compare-and-set expectation. */
  const expectedFreeProduct = knownFreeProduct.current;
  /** Billing is being read again after a choice: the choice waits for the current expectation. A failed read keeps
   * the last one, which the server compares before it changes anything. */
  const freeChoiceRefreshing = billing.refreshing;
  const freeProductTitle = eligibility?.code === 'FREE_PRODUCT_TAKEN' ? eligibility.freeProductTitle : undefined;
  const freeChoiceModal = 'editor-choose-free-product-modal';
  useEffect(() => {
    // Free only: a paid plan never reaches this, so it reads nothing more.
    if (!billingAfterPublish.current) return;
    billingAfterPublish.current = false;
    billing.refresh();
  });
  /** Another product, not marked deleted in Shopify, holds Free: choosing this one stops it. */
  const liveFreeHolder =
    typeof expectedFreeProduct === 'string' &&
    expectedFreeProduct !== productNumber &&
    !knownFreeProductDeleted.current;
  /** Free, and this published product isn't the Free product while the slot is free or held by a product marked
   * deleted in Shopify (§6.6): nothing to publish, so the editor offers the choice itself. A live holder is the
   * publish refusal's case, except right after a choice found one chosen meanwhile. Only the current plan decides
   * checkout, so a paid plan with a pending move to Free (whose Billing view also carries the Free choice) shows none;
   * it can choose ahead from the Products list. Paid plans read no Free fields. */
  const freeNotChosen =
    !freeProductTaken &&
    freeChoice !== 'chosen' &&
    currentPlanFree.current &&
    expectedFreeProduct !== undefined &&
    expectedFreeProduct !== productNumber &&
    !!view?.config?.publication.activeRevisionId &&
    (!liveFreeHolder || freeChoice === 'changed');
  async function chooseForFree() {
    const number = productNumber;
    if (!number || expectedFreeProduct === undefined || freeChoiceRefreshing || freeChoiceBusy.current) return;
    freeChoiceBusy.current = true;
    chosenFromNotice.current = freeNotChosen;
    setFreeChoice('saving');
    let outcome: 'chosen' | 'changed' | 'owner' | 'failed' = 'failed';
    try {
      const result = await chooseFreeProduct(number, expectedFreeProduct);
      outcome = result === 'selected' ? 'chosen' : result === 'changed' ? 'changed' : 'owner';
    } catch {
      outcome = 'failed';
    } finally {
      // Hidden while the dialog is still in the document: App Bridge loses a hide sent after it leaves.
      document
        .getElementById(freeChoiceModal)
        ?.dispatchEvent(Object.assign(new Event('command'), { command: '--hide' }));
      setFreeChoice(outcome);
      if (outcome === 'chosen') setRemote('idle');
      freeChoiceBusy.current = false;
      // Publish eligibility (and the holding product's name) and the current choice are read again either way.
      billing.refresh(outcome === 'chosen' ? { freeProductId: number, freeProductDeleted: false } : undefined);
      requestStatusCheck((count) => count + 1);
    }
  }
  useEffect(() => {
    // The refusal and its actions are gone: focus the outcome rather than leaving it on the page body.
    if (freeChoice === 'chosen') freeChosenNotice.current?.focus();
  }, [freeChoice]);
  useEffect(() => {
    // A refused write changes nothing on the canvas, so show its explanation where the merchant is: bring the banner
    // into view, then move focus to it. Focus is best effort: it waits two frames for an in-page review to close, but a
    // review the Shopify host owns closes outside this frame on its own schedule.
    if (!refusalShown) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        scrollInPage(refusalNotice.current, 'start');
        refusalNotice.current?.focus({ preventScroll: true });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [refusalShown]);
  async function retry() {
    if (!client.current) return;
    const owned = client.current;
    const publishing = owned.hasPendingPublication();
    activity.current++;
    try {
      setRemote('pending');
      const value = await owned.retry();
      await observe(value);
      setFollowUntil(0);
      setRemote(owned.hasPending() ? 'pending' : value.config?.publication.state === 'FAILED' ? 'failed' : 'idle');
    } catch (error) {
      if (client.current !== owned) return;
      setFollowUntil(0);
      // As for a save: someone else's draft won, so say that instead of leaving the outcome unknown. A refused
      // publish is no such conflict: the draft was saved.
      const conflict =
        error instanceof SelectedProductReviewChanged
          ? error.draftReplaced
          : !publishing && !owned.reachedPublication() && isDraftConflict(error);
      setRemote(failedRemote(owned, error, conflict ? 'conflict' : 'failed'));
    }
  }
  function isDraftConflict(error: unknown): boolean {
    return !!error && typeof error === 'object' && 'status' in error && error.status === 409 && !isShopifyBusy(error);
  }
  /** A write that is still unresolved stays pending; a server rejection is final; anything else is `otherwise`. */
  function failedRemote(owned: Client, error: unknown, otherwise: 'failed' | 'conflict'): Remote {
    const rejection = configRejectionFrom(error);
    if (owned.hasPending() && rejection?.code !== 'PUBLICATION_ANCHOR_CONFLICT') return 'pending';
    return rejection ? { kind: 'rejected', rejection } : otherwise;
  }
  const adapter: ProductEditorAdapter | null =
    initial && view && copyPorts
      ? {
          kind: 'production',
          currency: adopted ? currency.current! : storedCurrency!,
          selectionScope: selectionScope.current,
          publication,
          settled,
          copyPorts,
          readOnly: !canEdit.current || currencyReview,
          setupCopyAllowed: billing.productionTools,
          setupCopyUpgrade: billing.productionToolsUpgrade,
          logoLaterAllowed: billing.logoLater,
          shopifyDraft: view.product.status === 'DRAFT',
          hasPublished: !!view.config?.publication.activeRevisionId,
          publicationFailed:
            !!view.config &&
            isMerchantPublicationSettledFailure(view.config.publication.state) &&
            !client.current?.hasPending(),
          publicationProgressing,
          publicationNeedsReview,
          publicationBlocked:
            remote === 'conflict' ||
            remote === 'failed' ||
            (!!rejected && configRejectionNeedsReload(rejected)) ||
            (!!view.config &&
              (isMerchantPublicationOperatorBlocked(view.config.publication.state) ||
                isMerchantPublicationContinuing(view.config.publication.state))),
          revision: () => {
            const value = Number(view.config?.draftVersion ?? '0');
            if (!Number.isSafeInteger(value)) throw new Error('Unsupported draft version');
            return value;
          },
          pending: () => client.current?.hasPending() ?? false,
          getBindings: () => bindings.current,
          savedByRefusedPublish: () => publishSaved.current,
          restoreBindings: updateBindings,
          productChanging: (_previous, next) => {
            activity.current++;
            const projected = bindNewProductCells(next, bindings.current);
            bindings.current = projected.bindings;
            currentProduct.current = projected.product;
            return projected.product;
          },
          reviews,
          reviewMethod: (product, id, decision) => {
            const reviewed = reviewProductMethod(product, bindings.current, id, decision);
            updateBindings(reviewed.bindings);
            return reviewed.product;
          },
          saveIssues: (product) => {
            const sizes = product.views.reduce(
              (count, row) => count + row.placements.reduce((sum, placement) => sum + placement.sizes.length, 0),
              0,
            );
            return product.views.length > 16 || sizes > 64 ? [{ key: 'capacity', reason: 'capacity-exceeded' }] : [];
          },
          publicationIssues: (product) => {
            const issues: PlacementPublicationIssue[] = [];
            const count = product.views.reduce((sum, row) => sum + row.placements.length, 0);
            const sizes = product.views.reduce(
              (sum, row) => sum + row.placements.reduce((n, placement) => n + placement.sizes.length, 0),
              0,
            );
            const methods = new Set(
              product.views.flatMap((row) => row.placements.flatMap((placement) => placement.methodIds)),
            );
            if (
              product.views.length > 16 ||
              count > 32 ||
              sizes > 64 ||
              methods.size > 32 ||
              (product.variantPhotos?.variants.length ?? 0) > 250
            )
              issues.push({ key: 'capacity', reason: 'capacity-exceeded' });
            for (const row of reviews)
              issues.push({ key: `methods.${row.methodId}.review`, reason: 'method-review-required' });
            for (const entry of product.views)
              if (
                entry.placements.length &&
                (!entry.calibration || !calibratedDimensions(entry.calibration, entry.placements[0]!.rect))
              )
                issues.push({
                  key: `views.${entry.id}.calibration`,
                  viewId: entry.id,
                  reason: 'production-dimensions-required',
                });
            return issues;
          },
          async loadMethods(signal) {
            const version = requestVersion.current;
            const catalogue = await authorizedRequest('/api/admin/methods?view=catalog', { signal });
            if (version !== requestVersion.current) throw new Error('Product context changed');
            const parsed = MethodCatalogViewSchema.parse(catalogue);
            records.current = parsed.methods;
            if (parsed.authority) methodAuthority.current = parsed.authority;
            if (parsed.currency !== currency.current) throw new Error('Review changed shop currency');
            return {
              methods: parsed.methods
                .filter((entry) => entry.configuration.pricing !== 'fixed' || entry.currency === adapter!.currency)
                .map((entry) => entry.configuration),
            };
          },
          async createMethod(input) {
            const version = requestVersion.current;
            const shopCurrency = currency.current;
            if (shopCurrency !== 'USD' && shopCurrency !== 'EUR') throw new Error('Shop currency unavailable');
            // The library limit, a conflict or a permission answer shows the dialog's "could not be added" message;
            // it does not close the product editor.
            const created = await createLibraryMethod({
              ...input,
              authority: methodAuthority.current,
              currency: shopCurrency,
            });
            if (version !== requestVersion.current) throw new Error('Product context changed');
            records.current = [
              ...records.current.filter((entry) => entry.configuration.id !== created.configuration.id),
              created,
            ];
            const { id, name, pricing, amount, explanation } = created.configuration;
            return { id, name, pricing, amount, explanation };
          },
          methodsApplied(placementId, change, choices, editedIds, editedCells) {
            const next = applyMethodImport({
              bindings: bindings.current,
              product: currentProduct.current!,
              placementId,
              change,
              choices,
              editedIds,
              editedCells,
              catalog: records.current,
              currency: adapter!.currency,
            });
            updateBindings(next);
          },
          priceEdited: (placementId, sizeId, methodId, amount) =>
            updateBindings(overrideProductPrice(bindings.current, placementId, sizeId, methodId, amount)),
          upload: async (image) => media.current!.upload(image),
          preview: launchCustomerPreview,
          async save(product) {
            const owned = client.current!;
            activity.current++;
            try {
              const value = await owned.save({
                version: 'selected-product-setup-v1',
                product: media.current!.canonical(product),
                methodBindings: canonicalBindingPrices(bindings.current),
              });
              const confirmed = await observe(value);
              setRemote('idle');
              return confirmed;
            } catch (error) {
              // Only the server's CAS answer (or the client's own changed-draft check) means another save won.
              if (client.current === owned)
                setRemote(failedRemote(owned, error, isDraftConflict(error) ? 'conflict' : 'failed'));
              throw error;
            }
          },
          async publish(product): Promise<ProductPublicationResult> {
            const owned = client.current!;
            setFreeChoice('idle');
            const savedBefore = owned.view()?.config?.draftVersion;
            publishSaved.current = null;
            activity.current++;
            try {
              const value = await owned.publish({
                version: 'selected-product-setup-v1',
                product: media.current!.canonical(product),
                methodBindings: canonicalBindingPrices(bindings.current),
              });
              const confirmed = await observe(value);
              if (
                value.config &&
                isMerchantPublicationSettledFailure(value.config.publication.state) &&
                !owned.hasPending()
              ) {
                // #466: an abandoned request is settled and its product restored; Publish stays allowed.
                publishSaved.current = confirmed;
                setRemote(value.config.publication.state === 'FAILED' ? 'failed' : 'idle');
                return { status: 'rejected' };
              }
              if (value.config?.publication.state !== 'ACTIVE' || owned.hasPending()) {
                setRemote('pending');
                return { status: 'pending' };
              }
              setRemote('idle');
              requestStatusCheck((count) => count + 1);
              return {
                status: 'published',
                state: {
                  version: 1,
                  draft: confirmed,
                  published: confirmed,
                  revision: Number(value.config.draftVersion),
                },
              };
            } catch (error) {
              if (error instanceof SelectedProductPublicationBlocked) {
                publishSaved.current = await observe(error.view);
                const blocked = error.view.config;
                if (
                  blocked?.publishEligibility.code === 'FREE_PRODUCT_TAKEN' &&
                  !isMerchantPublicationOperatorBlocked(blocked.publication.state)
                ) {
                  // Free's one product is held elsewhere: the same refusal, and ways out, as the publish request's 422.
                  const rejection: ConfigRejection = {
                    code: 'FREE_PRODUCT_TAKEN',
                    reason: blocked.publishEligibility.reason ?? '',
                    path: null,
                  };
                  setRemote({ kind: 'rejected', rejection });
                  throw Object.assign(new Error(rejection.reason), { status: 422, code: rejection.code });
                }
                setRemote('failed');
                return { status: 'rejected' };
              }
              if (error instanceof SelectedProductReviewChanged) {
                const product = await observe(error.view);
                setRemote('idle');
                return { status: 'changed', product };
              }
              if (
                client.current === owned &&
                owned.hasPendingPublication() &&
                error instanceof SelectedProductPublicationInProgress
              ) {
                // The server answered and still carries it; the editor stopped continuing it: offer Retry.
                setRemote('pending');
                return { status: 'pending' };
              }
              if (client.current === owned && owned.hasPendingPublication() && isUnansweredRequest(error)) {
                // No answer arrived (deadline or lost response): the request may still be publishing.
                setFollowUntil(Date.now() + PUBLICATION_FOLLOW_MS);
                setRemote('pending');
                return { status: 'pending' };
              }
              const saved = owned.view();
              if (
                client.current === owned &&
                configRejectionFrom(error) &&
                !owned.hasPending() &&
                saved?.config &&
                saved.config.draftVersion !== savedBefore
              )
                // The draft save committed before the publish request was refused: the editor adopts the saved draft.
                publishSaved.current = await observe(saved).catch(() => null);
              if (client.current === owned) {
                const failure = failedRemote(owned, error, 'failed');
                setRemote(failure);
                if (
                  failure === 'pending' &&
                  error &&
                  typeof error === 'object' &&
                  'status' in error &&
                  typeof error.status === 'number' &&
                  !configRejectionFrom(error)
                )
                  return { status: 'retry-required' };
              }
              throw error;
            }
          },
        }
      : null;
  if (productRead.phase === 'missing' && !initial) return <AdminNotFound t={t} />;
  if (failed && !initial)
    return (
      <s-page heading={t('editor:placementWorkflowPreview.productCouldNotBeLoaded')}>
        <s-banner tone="critical">
          {t(
            historicalReview === 'pricing'
              ? 'editor:placementWorkflowPreview.realHistoricalPricingReview'
              : historicalReview === 'appearance'
                ? 'editor:placementWorkflowPreview.realHistoricalAppearanceReview'
                : 'editor:placementWorkflowPreview.tryReloadingPage',
          )}
        </s-banner>
        <s-button onClick={() => void load()}>{t('common:actions.retry')}</s-button>
      </s-page>
    );
  if (!initial || !adapter || !view) return null;
  return (
    // The host's notices and the editor share one viewport-high column (placement-workflow-preview.css).
    <div class="product-editor-host">
      {currencyReview && (
        <s-banner tone="warning">
          {t('editor:placementWorkflowPreview.realCurrencyReview', { currency: currency.current! })}
          <s-button
            onClick={() => {
              client.current!.adoptCurrency(currency.current!);
              const next = structuredClone(bindings.current);
              for (const binding of Object.values(next))
                for (const price of Object.values(binding.prices)) price.source = 'product';
              updateBindings(next);
              setAdopted(true);
            }}
          >
            {t('editor:placementWorkflowPreview.realReviewCurrency')}
          </s-button>
        </s-banner>
      )}
      {/* #466: the server-projected publication notice has its own banner; the write-state banner below
          keeps its own retry, rejection and reload behaviour (one owner per state). */}
      {notice && <s-banner tone={notice.tone}>{t(`editor:placementWorkflowPreview.${notice.key}`)}</s-banner>}
      {storePreparing !== null && rejected?.code !== 'STORE_PREPARING' && (
        <s-banner tone="info" data-store-preparing="">
          {storePreparingNoticeText(storePreparing, t, formatLocale, 'editor')}
        </s-banner>
      )}
      {freeChoice === 'chosen' && (
        <div ref={freeChosenNotice} tabIndex={-1}>
          <s-banner tone="success">
            {t(
              chosenFromNotice.current
                ? 'editor:placementWorkflowPreview.configRejection.freeProductChosenLive'
                : 'editor:placementWorkflowPreview.configRejection.freeProductChosen',
            )}
          </s-banner>
        </div>
      )}
      {freeNotChosen && (
        <s-banner tone="info">
          <s-stack gap="small-200">
            <s-paragraph>{t('editor:placementWorkflowPreview.configRejection.freeProductNotChosen')}</s-paragraph>
            {freeChoice === 'changed' && (
              <s-paragraph>{t('editor:placementWorkflowPreview.configRejection.freeProductChanged')}</s-paragraph>
            )}
            {freeChoice === 'owner' && <s-paragraph>{t('products:freeProduct.ownerRequired')}</s-paragraph>}
            {freeChoice === 'failed' && <s-paragraph>{t('products:freeProduct.failed')}</s-paragraph>}
          </s-stack>
          {canEdit.current && (
            <s-button
              slot="secondary-actions"
              disabled={freeChoiceRefreshing}
              commandFor={freeChoiceModal}
              command="--show"
            >
              {t('editor:placementWorkflowPreview.configRejection.chooseFreeProduct')}
            </s-button>
          )}
        </s-banner>
      )}
      {freeProductTaken && rejected && (
        <div ref={refusalNotice} tabIndex={-1} data-refusal-notice={refusalShown ? '' : undefined}>
          <s-banner tone={configRejectionTone(rejected)}>
            <s-stack gap="small-200">
              <s-paragraph>{freeProductTakenText(t, freeProductTitle)}</s-paragraph>
              {freeChoice === 'changed' && (
                <s-paragraph>{t('editor:placementWorkflowPreview.configRejection.freeProductChanged')}</s-paragraph>
              )}
              {freeChoice === 'owner' && <s-paragraph>{t('products:freeProduct.ownerRequired')}</s-paragraph>}
              {freeChoice === 'failed' && <s-paragraph>{t('products:freeProduct.failed')}</s-paragraph>}
            </s-stack>
            {expectedFreeProduct !== undefined && canEdit.current && (
              <s-button
                slot="secondary-actions"
                disabled={freeChoiceRefreshing}
                commandFor={freeChoiceModal}
                command="--show"
              >
                {t('editor:placementWorkflowPreview.configRejection.chooseFreeProduct')}
              </s-button>
            )}
            <s-button slot="secondary-actions" href="/admin/settings/billing">
              {t('products:actions.seePlansInBilling')}
            </s-button>
          </s-banner>
        </div>
      )}
      {(freeProductTaken || freeNotChosen) && expectedFreeProduct !== undefined && canEdit.current && (
        <s-modal id={freeChoiceModal} heading={t('editor:placementWorkflowPreview.configRejection.chooseFreeProduct')}>
          <s-stack gap="small-200">
            {/* A free slot or one held by a deleted product stops no live product, so nothing is said to stop. */}
            {(freeProductTaken || liveFreeHolder) && (
              <s-paragraph>
                {freeProductTaken && freeProductTitle
                  ? t('editor:placementWorkflowPreview.configRejection.chooseFreeProductConsequence', {
                      productName: freeProductTitle,
                    })
                  : t('editor:placementWorkflowPreview.configRejection.chooseFreeProductConsequenceUnnamed')}
              </s-paragraph>
            )}
            <s-paragraph>{t('products:freeProduct.explanation')}</s-paragraph>
          </s-stack>
          <s-button slot="secondary-actions" commandFor={freeChoiceModal} command="--hide">
            {t('common:actions.cancel')}
          </s-button>
          <s-button
            slot="primary-action"
            variant="primary"
            loading={freeChoice === 'saving'}
            disabled={freeChoiceRefreshing}
            onClick={() => void chooseForFree()}
          >
            {t('products:freeProduct.confirm')}
          </s-button>
        </s-modal>
      )}
      {(remote !== 'idle' || reviewInBanner) && !freeProductTaken && (
        <div ref={refusalNotice} tabIndex={-1} data-refusal-notice={refusalShown ? '' : undefined}>
          <s-banner
            tone={
              publicationProgressing && !reviewInBanner
                ? 'info'
                : remote === 'pending'
                  ? 'warning'
                  : rejected && !reviewInBanner
                    ? configRejectionTone(rejected)
                    : 'critical'
            }
          >
            {rejected && !reviewInBanner
              ? configRejectionText(rejected, t, formatLocale)
              : t(
                  view.config && (reviewInBanner || (remote === 'failed' && !view.config.publishEligibility.allowed))
                    ? 'editor:placementWorkflowPreview.realPublicationBlocked'
                    : view.config?.publication.state === 'FAILED' && !client.current?.hasPending()
                      ? 'editor:placementWorkflowPreview.realPublicationFailed'
                      : publicationProgressing
                        ? 'editor:placementWorkflowPreview.realPublicationProgress'
                        : remote === 'conflict'
                          ? 'editor:placementWorkflowPreview.realDraftConflict'
                          : // #965: the same test as the Retry button below. With nothing pending (a refused or
                            // no-effect write, or a save whose read-back failed) there is no request to retry; the
                            // banner offers the reload instead, and the outcome is not claimed either way.
                            client.current?.hasPending()
                            ? 'editor:placementWorkflowPreview.realSaveFailed'
                            : 'editor:placementWorkflowPreview.realSaveFailedNothingToRetry',
                )}
            {!rejected && (view.config?.publication.reason || view.config?.publishEligibility.reason) && (
              <s-paragraph>{view.config.publication.reason ?? view.config.publishEligibility.reason}</s-paragraph>
            )}
            {client.current?.hasPending() &&
              !publicationProgressing &&
              rejected?.code !== 'PUBLICATION_ANCHOR_CONFLICT' && (
                <s-button onClick={() => void retry()}>{t('common:actions.retry')}</s-button>
              )}
            {!client.current?.hasPending() && (!rejected || configRejectionNeedsReload(rejected)) && (
              <s-button onClick={() => location.reload()}>
                {t(
                  rejected
                    ? 'editor:placementWorkflowPreview.configRejection.reloadAndDiscard'
                    : 'editor:placementWorkflowPreview.realReloadDraft',
                )}
              </s-button>
            )}
          </s-banner>
        </div>
      )}
      <PlacementEditor initial={initial} adapter={adapter} />
    </div>
  );
}
export default withAdminLocale(SelectedProductContainer);
