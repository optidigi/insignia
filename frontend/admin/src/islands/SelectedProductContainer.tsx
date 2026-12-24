import {
  MERCHANT_PHOTO_LATE,
  MerchantDraftSchema,
  MerchantPreferencesViewSchema,
  MethodCatalogViewSchema,
  type PlacementProduct,
  type VersionedMethodConfiguration,
} from '@insignia/contracts';
import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { AdminNotFound } from '../components/AdminNotFound';
import { previewInStore } from '../placement/placement-customer-preview.mts';
import { useAdminLocale, withAdminLocale } from '../shared/admin-i18n';
import { useAdminPageReady } from '../shared/admin-page-ready';
import { authenticatedJson, isShopifyBusy, isUnansweredRequest } from '../shared/admin-request';
import type { ConfigView } from '../shared/admin-view';
import { sessionStore } from '../shared/browser-storage';
import {
  blockedPublicationRejection,
  type ConfigRejection,
  configRejectionFrom,
  configRejectionNeedsReload,
  configRejectionText,
  configRejectionTone,
  freeProductTakenText,
  publicationDetailText,
} from '../shared/config-rejection';
import { productNumber } from '../shared/product-number.ts';
import { initialRemoteReadState, remoteReadReducer } from '../shared/remote-read-state';
import { showAfterDialog } from '../shared/scroll-in-page.ts';
import { storePreparingNoticeText, useStorePreparingUntil } from '../shared/store-preparing';
import { useMonthlyBilling } from '../shared/use-monthly-billing.js';
import { LegacyVariantPhotoError } from './legacy-variant-photos';
import { createLibraryMethod } from './method-catalog-transport';
import {
  type ContinuedRefusal,
  continuedRefusalAfter,
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationSettledFailure,
  isMerchantPublicationStopped,
  publicationNotice,
} from './publication-state';
import {
  type NotReplaceable,
  PlacementEditor,
  type ProductEditorAdapter,
  type ProductEditorHandle,
  type ProductPublicationResult,
} from './SelectedProductEditor';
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
import {
  isBlankSetup,
  productPhotoRemovedInShopify,
  removedPhotoIds,
  removedPhotoIssues,
  selectedProductFromConfig,
  UnsupportedHistoricalPricingError,
  withoutGoneUploads,
} from './selected-product-view';
import TakeOffCustomizationDialog from './take-off-customization';
import { useFreeProductChoice } from './use-free-product-choice';

/** `rejected`: the server refused the write and nothing is pending, so the merchant fixes the edit and saves anew. */
type Remote =
  | 'idle'
  | 'pending'
  /** This page's own save may or may not have arrived; editing goes on and the next save or publish settles it. */
  | 'unsettled'
  | 'failed'
  | 'conflict'
  /** `continued`: the refusal of a stopped publish this tab sent again (#1161), not of this tab's own edit. */
  | { kind: 'rejected'; rejection: ConfigRejection; continued?: ContinuedRefusal };
type FinishedKey = 'takeOff.done' | 'takeOff.failed' | 'realPublished' | 'realPublicationFailed';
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
  companyPrices = false,
}: {
  productId: string;
  monthlyBilling?: boolean;
  companyPrices?: boolean;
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
  /** The last save changed nothing because Shopify was busy; Save simply works again. */
  const [saveBusy, setSaveBusy] = useState(false);
  /** The banner that explains a refused save or publish; the merchant may be looking at the canvas, far below it. */
  const refusalNotice = useRef<HTMLDivElement>(null);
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
  /** #1161: this tab is sending a stopped publish again, or did; its outcome is then shown here. */
  const [continued, setContinued] = useState<'no' | 'sending' | 'sent'>('no');
  /** Taking customization off: the open question, the request this tab is sending, and `sent` once that ended. */
  const [takeOff, setTakeOff] = useState<'idle' | 'asking' | 'sending' | 'sent'>('idle');
  /** The merchant stopped a removal, or it failed: a take-off that still runs no longer ends in one. */
  const [removalEnded, setRemovalEnded] = useState(false);
  /** Publishes that went live after their own request ended without saying so; the editor confirms each. */
  const [publishedLater, setPublishedLater] = useState(0);
  // What the publish review was told about the wait; a status read may not know it yet.
  const [preparingUntil, setPreparingUntil] = useState<string | null>(null);
  /** The client that is sending it: a reload's new client is free to send. */
  const continueBusy = useRef<Client | null>(null);
  /** The banner with the publication's own state: progress, stopped, finished or a server-projected notice. */
  const publicationBanner = useRef<HTMLDivElement>(null);
  const [settled, setSettled] = useState<PlacementProduct | undefined>();
  /** The draft the current publish's own save stored, when that publish is then refused. */
  const publishSaved = useRef<PlacementProduct | null>(null);
  const [adopted, setAdopted] = useState(false);
  const [, renderMetadata] = useState(0);
  const client = useRef<Client | null>(null);
  const media = useRef<Media | null>(null);
  const bindings = useRef<ProductMethodBindings>({});
  const currentProduct = useRef<PlacementProduct | null>(null);
  /** The publish problems of the views and appearances whose uploaded photo is gone, by key. */
  const goneUploads = useRef<ReadonlySet<string>>(new Set());
  const records = useRef<VersionedMethodConfiguration[]>([]);
  const currency = useRef<string | null>(null);
  /** The catalogue's write authority, sent with an editor-created library method. */
  const methodAuthority = useRef('');
  const canEdit = useRef(false);
  const selectionScope = useRef('');
  const requestVersion = useRef(0);
  const activity = useRef(0);
  const editor = useRef<ProductEditorHandle | null>(null);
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
        const newer = !owned.adoptObservation(fresh);
        if (newer) {
          const refused = await showNewer(owned, fresh).catch(() => 'unsaved' as const);
          if (version !== requestVersion.current || owned.isBusy() || owned.isUnverified() || refused === 'later')
            return;
          if (refused) {
            // An unconfirmed create or save may itself have made this version: only Retry can tell.
            if (!owned.hasPending() || owned.hasPendingPublication()) setRemote('conflict');
            return;
          }
        }
        if (publishing && !owned.hasPending()) {
          // The followed publication settled: adopt the server's confirmed draft, as a direct answer would.
          await observe(fresh);
          if (version !== requestVersion.current || started !== activity.current) return;
          setFollowUntil(0);
          setRemote(fresh.config?.publication.state === 'FAILED' ? 'failed' : 'idle');
          if (fresh.config?.publication.state === 'ACTIVE') setPublishedLater((count) => count + 1);
          return;
        }
        showPublication(fresh);
        const reviewed = currentProductMethodReviews(bindings.current, records.current);
        if (reviewed !== bindings.current) updateBindings(reviewed);
        if (!owned.hasPending())
          setRemote((previous) => {
            const observed = fresh.config?.publication;
            if (typeof previous === 'object' && previous.continued && observed) {
              const continued = continuedRefusalAfter(
                previous.continued,
                observed,
                previous.rejection.code === 'PUBLICATION_ANCHOR_CONFLICT',
              );
              if (continued) return continued === previous.continued ? previous : { ...previous, continued };
            } else if (newer) return 'idle';
            else if (previous !== 'pending') return previous;
            return observed?.state === 'FAILED' ? 'failed' : 'idle';
          });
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
  /** An earlier save is settled while a newer one is still to come: what it stored, as the editor keeps it. */
  function observeEarlier(value: ConfigView) {
    setView(value);
    const { product, methodBindings } = MerchantDraftSchema.parse(value.config?.draft).selectedSetup!;
    return { product: media.current!.display(product), bindings: methodBindings };
  }
  /** Publication/readiness metadata can advance without replacing the local authoring draft or CAS base. */
  function showPublication(fresh: ConfigView) {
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
  }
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
        (error.status === 401 || error.status === 403) &&
        // Only that photo arrived too late; the merchant still has access.
        !('code' in error && error.code === MERCHANT_PHOTO_LATE)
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
  async function openPhotos(value: ConfigView, target: Media) {
    const product = selectedProductFromConfig(value);
    return withoutGoneUploads(product, await target.hydrate(product.images));
  }
  async function hydrate(value: ConfigView, target: Media = media.current!) {
    const opened = await openPhotos(value, target);
    // A save of the setup without them must not take the notice away before other photos are chosen.
    if (opened.gone.size) goneUploads.current = opened.gone;
    return target.display(opened.product);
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
  /** Shows the newer draft another tab saved, unless something here is unsaved or open. Resolves with what refused it. */
  async function showNewer(owned: Client, fresh: ConfigView): Promise<NotReplaceable | null> {
    const refused = owned.isNewer(fresh) ? notReplaceable.current() : 'unsaved';
    if (refused) return refused;
    const started = activity.current;
    const draft = MerchantDraftSchema.parse(fresh.config!.draft);
    // Read again with it: a Method added in the other tab is not a deleted one.
    const catalogue = MethodCatalogViewSchema.parse(await authorizedRequest('/api/admin/methods?view=catalog'));
    if (
      catalogue.authority !== methodAuthority.current ||
      [catalogue.currency, fresh.config!.currentShopCurrency ?? catalogue.currency, draft.shopCurrency].some(
        (value) => value !== currency.current,
      )
    )
      return 'unsaved';
    const target = media.current!;
    const opened = await openPhotos(fresh, target);
    const product = target.display(opened.product);
    // The merchant may have started something meanwhile. From here to the end nothing else can run.
    const now = notReplaceable.current();
    if (now) return now;
    if (started !== activity.current || !owned.adoptNewer(fresh)) return 'later';
    goneUploads.current = opened.gone;
    records.current = catalogue.methods;
    bindings.current = currentProductMethodReviews(draft.selectedSetup?.methodBindings ?? {}, catalogue.methods);
    currentProduct.current = product;
    editor.current!.replace(product);
    setView(fresh);
    setSettled(product);
    setSaveBusy(false);
    return null;
  }
  async function load() {
    const version = ++requestVersion.current;
    activity.current++;
    client.current?.dispose();
    observeProduct({ type: 'read-started', request: version });
    setHistoricalReview(null);
    setSaveBusy(false);
    setContinued('no');
    setTakeOff('idle');
    goneUploads.current = new Set();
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
      let value = await ownedClient.load().catch((error: unknown) => {
        // Only the product read says the shop does not have this product; a later 404 is an ordinary failure.
        if (error && typeof error === 'object' && 'status' in error && error.status === 404)
          observeProduct({ type: 'read-failed', request: version, status: 404, message: '' });
        throw error;
      });
      let interrupted: Remote | null = null;
      if (observed.current?.canEdit && ownedClient.hasPending() && !ownedClient.hasPendingPublication())
        // A save this tab left without an answer is finished before the product shows, never by a later click.
        try {
          value = await ownedClient.retry();
        } catch (error) {
          interrupted = failedRemote(ownedClient, error, isDraftConflict(error) ? 'conflict' : 'failed');
        }
      if (version !== requestVersion.current) return;
      const prefs = observed.current;
      if (!prefs) throw new Error('Product authority unavailable');
      const catalogue = MethodCatalogViewSchema.parse(
        await authenticatedJson<unknown>('/api/admin/methods?view=catalog'),
      );
      if (version !== requestVersion.current) return;
      if (!catalogue.currency) throw new Error('Shop currency unavailable');
      if (catalogue.shop !== prefs.shop || catalogue.authority !== prefs.authority)
        throw new Error('Product authority changed while loading');
      if (value.config?.currentShopCurrency && value.config.currentShopCurrency !== catalogue.currency)
        throw new Error('Shop currency changed while loading');
      ownedMedia = createSelectedProductMedia(productId, prefs.authority, { request: authorizedRequest });
      const product = await hydrate(value, ownedMedia).catch((error: unknown) => {
        if (
          version === requestVersion.current &&
          (error instanceof UnsupportedHistoricalPricingError || error instanceof LegacyVariantPhotoError)
        ) {
          // The editor cannot show this old setup, but its customization can still be taken off.
          client.current = ownedClient;
          canEdit.current = prefs.canEdit === true;
          setView(value);
        }
        throw error;
      });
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
      setRemote(interrupted ?? (ownedClient.hasPending() ? 'pending' : 'idle'));
      observeProduct({ type: 'read-succeeded', request: version, value: true });
      if (!value.config?.publication.activeRevisionId) void checkPublicationWait();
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
  const currencyReview = !!initial && !!view?.config && storedCurrency !== currency.current && !adopted;
  /** The Free product question is open. */
  const freeAsking = useRef(false);
  /** Why the shown draft must stay when another tab saved a newer one; null when nothing here would be lost. */
  const notReplaceable = useRef<() => NotReplaceable | null>(() => 'later');
  notReplaceable.current = () => {
    if (remote === 'pending') return 'later';
    if (takeOff === 'asking' || (freeAsking.current && document.getElementById(free.modalId))) return 'unsaved';
    if (storedCurrency !== currency.current || !editor.current) return 'unsaved';
    return editor.current.notReplaceable();
  };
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
  const storePreparing = useStorePreparingUntil(
    [view?.storePreparingUntil, preparingUntil].filter(Boolean).sort().at(-1),
  );
  // A published product photo removed in Shopify stays in the Designer until the merchant chooses again (T3b-2).
  const photoRemoved = useMemo(
    () => !!view?.config?.publication.activeRevisionId && productPhotoRemovedInShopify(view),
    [view],
  );
  const state = view?.config?.publication.state;
  const takingOff = view?.config?.publication.takingOff === true;
  // A current support refusal takes precedence over the older advice to publish again.
  const notice =
    state && view?.config && !(state === 'ABANDONED_RESTORED' && rejected?.code === 'PUBLICATION_ANCHOR_CONFLICT')
      ? publicationNotice(view.config.publication)
      : null;
  /** A publish this tab did not send, or whose key it lost: running somewhere, or stopped until someone continues it.
   * A tab that holds the request has the write-state banner with Retry instead. */
  const elsewhere =
    !!state &&
    !notice &&
    isMerchantPublicationContinuing(state) &&
    !client.current?.hasPending() &&
    view?.config?.publication;
  /** Sending it again can still help after any refusal but these: a failed plan check, for example, is refused too. */
  const refusedForGood =
    !!rejected && (configRejectionNeedsReload(rejected) || rejected.code === 'PUBLICATION_ANCHOR_CONFLICT');
  const stopped =
    !!elsewhere &&
    continued !== 'sending' &&
    (remote === 'idle' || (!!rejected && !refusedForGood)) &&
    isMerchantPublicationStopped(elsewhere);
  const runsElsewhere = (takeOff === 'sending' || (!!elsewhere && !stopped)) && remote === 'idle';
  /** What a request this tab sent without custody came to. Only a take-off ends in DRAFT, and one that left the product
   * published did not happen. */
  const finished = ((): { tone: 'success' | 'critical'; key: FinishedKey } | null => {
    if (remote !== 'idle' || takeOff === 'sending' || (continued === 'no' && takeOff !== 'sent')) return null;
    if (state === 'DRAFT') return { tone: 'success', key: 'takeOff.done' };
    if (state !== 'ACTIVE' && state !== 'FAILED') return null;
    if (takeOff === 'sent' || takingOff) return { tone: 'critical', key: 'takeOff.failed' };
    return state === 'ACTIVE'
      ? { tone: 'success', key: 'realPublished' }
      : { tone: 'critical', key: 'realPublicationFailed' };
  })();
  /** The existing review states stay in the write-state banner; a state with its own notice does not. */
  const reviewInBanner = publicationNeedsReview && !notice;
  const eligibility = view?.config?.publishEligibility;
  /** Free's one live product is held by another product: the refused publish (422), or the publish the saved view
   * made ineligible (adapter.publish turns that into the same rejection). It has its own banner, with its ways out. */
  const freeProductTaken = !reviewInBanner && rejected?.code === 'FREE_PRODUCT_TAKEN';
  /** The refusal a banner is explaining: a review state in the write-state banner says something else instead. */
  const refusalShown = reviewInBanner ? null : rejected;
  const detail = view?.config ? publicationDetailText(view.config, t) : null;
  const freeProductTitle = eligibility?.code === 'FREE_PRODUCT_TAKEN' ? eligibility.freeProductTitle : undefined;
  const free = useFreeProductChoice({
    productId,
    activeRevision: view ? (view.config?.publication.activeRevisionId ?? null) : undefined,
    billing,
    refused: freeProductTaken,
    onSettled: (chosen) => {
      if (chosen) setRemote('idle');
      // Chosen from the publish dialog, which has closed: the refusal's banner says why it didn't work. The notice of a
      // published product says so itself.
      else if (freeTakenAhead && !free.notChosen)
        setRemote({ kind: 'rejected', rejection: { code: 'FREE_PRODUCT_TAKEN', reason: '', path: null } });
      requestStatusCheck((count) => count + 1);
    },
  });
  /** Free is also refused while no product is chosen yet and others are published: then nobody holds it. */
  const freeRefusalText =
    free.noneChosen && !freeProductTitle
      ? t('editor:placementWorkflowPreview.configRejection.freeProductNoneChosen')
      : freeProductTakenText(t, freeProductTitle);
  /** The same refusal, known before a publish: from the editor read, or from Billing while that read judged no
   * publishable draft. */
  const freeTakenAhead =
    !free.holdsFree &&
    !eligibility?.allowed &&
    ((eligibility?.refusalCode ?? eligibility?.code) === 'FREE_PRODUCT_TAKEN' || free.heldByOther);
  /** Whether the last read of the product says another one holds Free; undefined until it is read. */
  const readsFreeTaken = eligibility && (eligibility.refusalCode ?? eligibility.code) === 'FREE_PRODUCT_TAKEN';
  const lastReadsFreeTaken = useRef(readsFreeTaken);
  useEffect(() => {
    // The choice or the plan changed, perhaps in another tab: the Billing read behind the Free notices is out of date.
    if (lastReadsFreeTaken.current !== undefined && readsFreeTaken !== undefined) billing.refresh();
    lastReadsFreeTaken.current = readsFreeTaken;
  }, [readsFreeTaken]);
  useEffect(() => {
    // A choice in another tab that the product read can't show: the holder was deleted in Shopify, or another refusal
    // hides the Free one.
    if (!free.notChosen) return;
    const visible = () => {
      if (document.visibilityState === 'visible') billing.refresh();
    };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [free.notChosen]);
  /** The live version may lack the saved draft, so there is something to publish. */
  const newerChanges =
    state !== 'ACTIVE' || view?.config?.publication.sourceDraftVersion !== view?.config?.draftVersion;
  const freeNotice = useRef<HTMLDivElement>(null);
  const freeChoiceRefused = free.choice === 'changed' || free.choice === 'owner' || free.choice === 'failed';
  useEffect(() => {
    // Chosen from the publish dialog, far below: the notice says why it didn't work.
    if (free.notChosen && freeChoiceRefused) return showAfterDialog(() => freeNotice.current);
  }, [free.choice]);
  useEffect(() => {
    // A refused write changes nothing on the canvas, so show its explanation where the merchant is: bring the banner
    // into view, then move focus to it. Focus is best effort: it waits two frames for an in-page review to close, but a
    // review the Shopify host owns closes outside this frame on its own schedule.
    if (!refusalShown) return;
    return showAfterDialog(() => {
      // A refused Continue can come minutes after the click, when the merchant is working somewhere else.
      const focused = document.activeElement;
      if (
        typeof remote === 'object' &&
        remote.continued &&
        !(document.hasFocus() && (focused === document.body || publicationBanner.current?.contains(focused)))
      )
        return null;
      return refusalNotice.current;
    });
  }, [refusalShown]);
  useEffect(() => {
    // Continue and the banners after it replace each other: focus the one shown now rather than leaving it on the page
    // body. Focus the merchant moved elsewhere meanwhile stays there, also outside this frame (the Shopify admin).
    if ((continued !== 'no' || takeOff === 'sent') && document.hasFocus() && document.activeElement === document.body)
      (publicationBanner.current ?? refusalNotice.current)?.focus({ preventScroll: true });
  }, [continued, takeOff, state, remote]);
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
      if (
        (publishing || owned.reachedPublication()) &&
        !owned.hasPending() &&
        value.config?.publication.state === 'ACTIVE'
      )
        setPublishedLater((count) => count + 1);
    } catch (error) {
      if (client.current !== owned) return;
      setFollowUntil(0);
      // As for a save: someone else's draft won, so say that instead of leaving the outcome unknown. A refused
      // publish is no such conflict: the draft was saved.
      const conflict = !publishing && !owned.reachedPublication() && isDraftConflict(error);
      setRemote(failedRemote(owned, error, conflict ? 'conflict' : 'failed'));
    }
  }
  /** #1161: the merchant continues a publish that stopped, here or in another tab. The editor's draft is not part of it:
   * the ordinary status read refreshes only the publication, so edits stay. */
  async function continueStopped() {
    const owned = client.current;
    if (!owned || continueBusy.current === owned) return;
    continueBusy.current = owned;
    setContinued('sending');
    setRemote((previous) => (typeof previous === 'object' && previous.continued ? 'idle' : previous));
    let rejection: ConfigRejection | null = null;
    try {
      await owned.continueStopped();
    } catch (error) {
      // A refusal says why. After any other failure the status read shows whether it is still stopped.
      rejection = configRejectionFrom(error);
    } finally {
      if (continueBusy.current === owned) continueBusy.current = null;
    }
    if (client.current !== owned) return;
    activity.current++;
    // This tab's own unresolved or refused write keeps its banner.
    if (rejection) {
      const refused: Remote = { kind: 'rejected', rejection, continued: 'refused' };
      setRemote((previous) => (previous === 'idle' ? refused : previous));
    }
    // It no longer counts as stopped until a read started after this says so.
    else
      setView((previous) =>
        previous?.config
          ? {
              ...previous,
              config: { ...previous.config, publication: { ...previous.config.publication, quiet: false } },
            }
          : previous,
      );
    setContinued('sent');
    requestStatusCheck((count) => count + 1);
  }
  /** Takes customization off the published product. The draft is not part of it, so edits stay. */
  async function takeOffCustomization() {
    const owned = client.current;
    if (!owned || takeOff === 'sending') return;
    setTakeOff('sending');
    setContinued('no');
    free.reset();
    setRemote('idle');
    let rejection: ConfigRejection | null = null;
    try {
      await owned.takeOff();
    } catch (error) {
      // A refusal says why. After any other failure the status read shows what became of it.
      rejection = configRejectionFrom(error);
    }
    const fresh = await owned.peek().catch(() => null);
    if (client.current !== owned) return;
    if (fresh && owned.adoptObservation(fresh)) showPublication(fresh);
    setTakeOff(rejection ? 'idle' : 'sent');
    if (rejection) {
      const refused: Remote = { kind: 'rejected', rejection };
      setRemote((previous) => (previous === 'idle' ? refused : previous));
    }
  }
  function isDraftConflict(error: unknown): boolean {
    return !!error && typeof error === 'object' && 'status' in error && error.status === 409 && !isShopifyBusy(error);
  }
  /** Shopify was too busy for a write, which had no effect and can simply be sent again. */
  function changedNothing(owned: Client, error: unknown): boolean {
    return isShopifyBusy(error) && !owned.hasPending() && !owned.isUnverified();
  }
  /** A write that is still unresolved stays pending; a server rejection is final; anything else is `otherwise`. */
  function failedRemote(owned: Client, error: unknown, otherwise: 'failed' | 'conflict'): Remote {
    const rejection = configRejectionFrom(error);
    if (owned.hasPending() && rejection?.code !== 'PUBLICATION_ANCHOR_CONFLICT')
      return owned.hasUnsettledSave() ? 'unsettled' : 'pending';
    return rejection ? { kind: 'rejected', rejection } : otherwise;
  }
  /** A failed check says nothing: the server still refuses a publish that is too early. */
  async function checkPublicationWait() {
    const owned = client.current;
    const until = await owned?.preparingUntil().catch(() => null);
    if (client.current === owned) setPreparingUntil(until ?? null);
  }
  const askTakeOff =
    canEdit.current && view?.config?.publication.activeRevisionId ? () => setTakeOff('asking') : undefined;
  const publicationBlocked =
    takeOff === 'sending' ||
    remote === 'conflict' ||
    remote === 'failed' ||
    (!!rejected && configRejectionNeedsReload(rejected)) ||
    (!!view?.config &&
      (isMerchantPublicationOperatorBlocked(view.config.publication.state) ||
        isMerchantPublicationContinuing(view.config.publication.state)));
  const adapter: ProductEditorAdapter | null =
    initial && view && copyPorts
      ? {
          kind: 'production',
          editor,
          currency: adopted ? currency.current! : storedCurrency!,
          selectionScope: selectionScope.current,
          publication,
          settled,
          copyPorts,
          readOnly: !canEdit.current || currencyReview || !!view.product.isGiftCard,
          setupCopyAllowed: billing.productionTools,
          setupCopyUpgrade: billing.productionToolsUpgrade,
          logoLaterAllowed: billing.logoLater,
          shopifyStatus: view.product.status,
          companyPrices,
          hasPublished: !!view.config?.publication.activeRevisionId,
          publicationFailed:
            !!view.config &&
            isMerchantPublicationSettledFailure(view.config.publication.state) &&
            !client.current?.hasPending(),
          publicationProgressing,
          publicationNeedsReview,
          ...(askTakeOff ? { takeOff: askTakeOff } : {}),
          removable:
            canEdit.current &&
            !!view.config &&
            (!!view.config.publication.inEffect || !isBlankSetup(view.config.draft)),
          live: !!view.config?.publication.inEffect,
          recheckPublication: () => {
            setRemovalEnded(true);
            // The server may show only some reads later that it is taking customization off.
            setFollowUntil(Date.now() + PUBLICATION_FOLLOW_MS);
            requestStatusCheck((count) => count + 1);
          },
          holdsFree: free.holdsFree,
          ...(freeTakenAhead
            ? {
                freeProductTaken: {
                  text: freeRefusalText,
                  // The plan or the choice may have changed in another tab.
                  recheck: () => {
                    billing.refresh();
                    requestStatusCheck((count) => count + 1);
                  },
                  checking: free.refreshing,
                  ...(free.known
                    ? {
                        choose: () =>
                          document.querySelector<HTMLElementTagNameMap['s-modal']>(`#${free.modalId}`)?.showOverlay(),
                      }
                    : {}),
                },
              }
            : {}),
          livePhotoRemoved: photoRemoved,
          removedPhotoStep: (product) => removedPhotoIssues(view, product)[0],
          goneUploads: goneUploads.current,
          removedPhotoIds: (product) => removedPhotoIds(view, product),
          liveViewIds: new Set(view.config?.publishedSetup?.product.views.map((row) => row.id)),
          publishedLater,
          publicationBlocked,
          ...(storePreparing === null
            ? view.config?.publication.activeRevisionId
              ? {}
              : { checkPublicationWait }
            : { publicationWait: storePreparingNoticeText(storePreparing, t, formatLocale, 'editor') }),
          revision: () => {
            const value = Number(view.config?.draftVersion ?? '0');
            if (!Number.isSafeInteger(value)) throw new Error('Unsupported draft version');
            return value;
          },
          pending: () => client.current?.hasPending() ?? false,
          // While it is being settled the client is busy, and the banner still stands.
          unsettledSave: () => remote === 'unsettled' || !!client.current?.hasUnsettledSave(),
          async abandonSave() {
            const owned = client.current!;
            activity.current++;
            try {
              await owned.abandonSave(observe);
              setRemote('idle');
              return currentProduct.current!;
            } catch (error) {
              if (client.current === owned) setRemote(failedRemote(owned, error, 'failed'));
              throw error;
            }
          },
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
            return [...issues, ...removedPhotoIssues(view, product)];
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
            if (!shopCurrency) throw new Error('Shop currency unavailable');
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
          ...(view.product.isGiftCard
            ? {}
            : {
                preview: (product, live, onError, options) =>
                  previewInStore({
                    draft: { product, live, photo: media.current!.photo },
                    read: () =>
                      authorizedRequest(
                        `/api/admin/products/${productNumber(productId)}/config`,
                      ) as Promise<ConfigView>,
                    t,
                    onError,
                    options,
                  }),
              }),
          async save(product, settledEarlier) {
            const owned = client.current!;
            activity.current++;
            setSaveBusy(false);
            setContinued((previous) => (previous === 'sent' ? 'no' : previous));
            setTakeOff((previous) => (previous === 'sent' ? 'idle' : previous));
            try {
              const value = await owned.save(
                {
                  version: 'selected-product-setup-v1',
                  product: media.current!.canonical(product),
                  methodBindings: canonicalBindingPrices(bindings.current, adapter!.currency),
                },
                (view) => settledEarlier?.(observeEarlier(view)),
              );
              const confirmed = await observe(value);
              setRemote('idle');
              return confirmed;
            } catch (error) {
              // Only the server's CAS answer (or the client's own changed-draft check) means another save won.
              if (client.current === owned && changedNothing(owned, error)) {
                setRemote('idle');
                setSaveBusy(true);
              } else if (client.current === owned)
                setRemote(failedRemote(owned, error, isDraftConflict(error) ? 'conflict' : 'failed'));
              throw error;
            }
          },
          async publish(product, _revision, settledEarlier): Promise<ProductPublicationResult> {
            const owned = client.current!;
            free.reset();
            setSaveBusy(false);
            setContinued('no');
            setTakeOff('idle');
            // Left by a stopped removal: only this publish's own missing answer is followed, without Retry meanwhile.
            setFollowUntil(0);
            let savedBefore = owned.view()?.config?.draftVersion;
            publishSaved.current = null;
            activity.current++;
            try {
              const value = await owned.publish(
                {
                  version: 'selected-product-setup-v1',
                  product: media.current!.canonical(product),
                  methodBindings: canonicalBindingPrices(bindings.current, adapter!.currency),
                },
                (view) => {
                  savedBefore = view.config?.draftVersion;
                  settledEarlier?.(observeEarlier(view));
                },
              );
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
                const state = error.view.config?.publication.state;
                const rejection =
                  state && isMerchantPublicationOperatorBlocked(state)
                    ? null
                    : blockedPublicationRejection(error.view, Date.now());
                if (rejection) {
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
                (configRejectionFrom(error) || isShopifyBusy(error)) &&
                !owned.hasPending() &&
                saved?.config &&
                saved.config.draftVersion !== savedBefore
              )
                // The draft save committed before the publish request was refused: the editor adopts the saved draft.
                publishSaved.current = await observe(saved).catch(() => null);
              if (client.current === owned && changedNothing(owned, error)) {
                // The publish dialog says it, and its Publish button sends a new request.
                setRemote('idle');
              } else if (client.current === owned) {
                const conflict = !owned.reachedPublication() && isDraftConflict(error);
                const failure = failedRemote(owned, error, conflict ? 'conflict' : 'failed');
                setRemote(failure);
                if (failure === 'conflict')
                  return { status: 'conflict', currentRevision: Number(owned.view()?.config?.draftVersion) };
                if (failure === 'unsettled') return { status: 'retry-required' };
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
  const loadFailure = failed && !initial && (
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
      {historicalReview && askTakeOff && (
        <s-button
          tone="critical"
          disabled={publicationBlocked || storePreparing !== null || !!client.current?.hasPending()}
          onClick={() => askTakeOff()}
        >
          {t('editor:placementWorkflowPreview.takeOff.action')}
        </s-button>
      )}
    </s-page>
  );
  if (loadFailure && !historicalReview) return loadFailure;
  if (!view || (!loadFailure && !(initial && adapter))) return null;
  return (
    // The host's notices and the editor share one viewport-high column (placement-workflow-preview.css).
    <div class="product-editor-host">
      {view.product.isGiftCard && (
        <s-banner tone="warning" data-gift-card="">
          {t('editor:placementWorkflowPreview.configRejection.giftCard')}
          {askTakeOff && (
            <s-button slot="secondary-actions" disabled={publicationBlocked} onClick={askTakeOff}>
              {t('editor:placementWorkflowPreview.takeOff.action')}
            </s-button>
          )}
        </s-banner>
      )}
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
      {(notice || runsElsewhere || stopped || finished) && (
        <div ref={publicationBanner} tabIndex={-1}>
          {notice && <s-banner tone={notice.tone}>{t(`editor:placementWorkflowPreview.${notice.key}`)}</s-banner>}
          {runsElsewhere && (
            <s-banner tone="info">
              <s-stack gap="small-200">
                <s-paragraph>
                  {t(
                    takeOff === 'sending' || takingOff
                      ? 'editor:placementWorkflowPreview.takeOff.progress'
                      : 'editor:placementWorkflowPreview.realPublicationProgress',
                  )}
                </s-paragraph>
                {takingOff && removalEnded && (
                  <s-paragraph>{t('editor:placementWorkflowPreview.takeOff.setupKept')}</s-paragraph>
                )}
              </s-stack>
            </s-banner>
          )}
          {finished && <s-banner tone={finished.tone}>{t(`editor:placementWorkflowPreview.${finished.key}`)}</s-banner>}
          {stopped && (
            <s-banner tone="warning">
              <s-stack gap="small-200">
                <s-paragraph>
                  {t(
                    takingOff
                      ? 'editor:placementWorkflowPreview.takeOff.stopped'
                      : 'editor:placementWorkflowPreview.publicationStopped',
                  )}
                </s-paragraph>
                {canEdit.current && !takingOff && (
                  <s-paragraph>{t('editor:placementWorkflowPreview.publicationStoppedContinue')}</s-paragraph>
                )}
              </s-stack>
              {canEdit.current && (
                <s-button slot="secondary-actions" onClick={() => void continueStopped()}>
                  {t(
                    takingOff
                      ? 'editor:placementWorkflowPreview.takeOff.continue'
                      : 'editor:configuration.publicationContinue',
                  )}
                </s-button>
              )}
            </s-banner>
          )}
        </div>
      )}
      {storePreparing !== null && rejected?.code !== 'STORE_PREPARING' && (
        <s-banner tone="info" data-store-preparing="">
          {storePreparingNoticeText(storePreparing, t, formatLocale, 'editor')}
        </s-banner>
      )}
      {free.chosen && (
        <div ref={free.chosenNotice} tabIndex={-1}>
          <s-banner tone="success">
            {t(
              free.choice === 'chosen-live' && !newerChanges
                ? 'editor:placementWorkflowPreview.configRejection.freeProductChosenLive'
                : 'editor:placementWorkflowPreview.configRejection.freeProductChosen',
            )}
          </s-banner>
        </div>
      )}
      {free.notChosen && (
        <div ref={freeNotice} tabIndex={-1}>
          <s-banner tone="info">
            <s-stack gap="small-200">
              <s-paragraph>{t('editor:placementWorkflowPreview.configRejection.freeProductNotChosen')}</s-paragraph>
              {free.choice === 'changed' && (
                <s-paragraph>{t('editor:placementWorkflowPreview.configRejection.freeProductChanged')}</s-paragraph>
              )}
              {free.choice === 'owner' && <s-paragraph>{t('products:freeProduct.ownerRequired')}</s-paragraph>}
              {free.choice === 'failed' && <s-paragraph>{t('products:freeProduct.failed')}</s-paragraph>}
            </s-stack>
            {canEdit.current && (
              <s-button slot="secondary-actions" disabled={free.refreshing} commandFor={free.modalId} command="--show">
                {t('editor:placementWorkflowPreview.configRejection.chooseFreeProduct')}
              </s-button>
            )}
          </s-banner>
        </div>
      )}
      {freeProductTaken && rejected && (
        <div ref={refusalNotice} tabIndex={-1} data-refusal-notice={refusalShown ? '' : undefined}>
          <s-banner tone={configRejectionTone(rejected)}>
            <s-stack gap="small-200">
              <s-paragraph>{freeRefusalText}</s-paragraph>
              {free.choice === 'changed' && (
                <s-paragraph>{t('editor:placementWorkflowPreview.configRejection.freeProductChanged')}</s-paragraph>
              )}
              {free.choice === 'owner' && <s-paragraph>{t('products:freeProduct.ownerRequired')}</s-paragraph>}
              {free.choice === 'failed' && <s-paragraph>{t('products:freeProduct.failed')}</s-paragraph>}
            </s-stack>
            {free.known && canEdit.current && (
              <s-button slot="secondary-actions" disabled={free.refreshing} commandFor={free.modalId} command="--show">
                {t('editor:placementWorkflowPreview.configRejection.chooseFreeProduct')}
              </s-button>
            )}
            <s-button slot="secondary-actions" href="/admin/settings/billing">
              {t('products:actions.seePlansInBilling')}
            </s-button>
          </s-banner>
        </div>
      )}
      {(freeProductTaken || freeTakenAhead || free.notChosen) && free.known && canEdit.current && (
        <s-modal
          id={free.modalId}
          heading={t('editor:placementWorkflowPreview.configRejection.chooseFreeProduct')}
          onShow={() => {
            freeAsking.current = true;
          }}
          onHide={() => {
            freeAsking.current = false;
          }}
        >
          <s-stack gap="small-200">
            {/* A free slot or one held by a deleted product stops no live product, so nothing is said to stop. */}
            {(freeProductTitle || free.liveHolder) && (
              <s-paragraph>
                {freeProductTitle
                  ? t('editor:placementWorkflowPreview.configRejection.chooseFreeProductConsequence', {
                      productName: freeProductTitle,
                    })
                  : t('editor:placementWorkflowPreview.configRejection.chooseFreeProductConsequenceUnnamed')}
              </s-paragraph>
            )}
            <s-paragraph>{t('products:freeProduct.explanation')}</s-paragraph>
          </s-stack>
          <s-button slot="secondary-actions" commandFor={free.modalId} command="--hide">
            {t('common:actions.cancel')}
          </s-button>
          <s-button
            slot="primary-action"
            variant="primary"
            loading={free.choice === 'saving'}
            disabled={free.refreshing}
            onClick={() => void free.choose()}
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
                : remote === 'pending' || remote === 'unsettled'
                  ? 'warning'
                  : rejected && !reviewInBanner
                    ? configRejectionTone(rejected)
                    : 'critical'
            }
          >
            {rejected && !reviewInBanner
              ? configRejectionText(rejected, t, formatLocale)
              : t(
                  remote === 'unsettled'
                    ? 'editor:placementWorkflowPreview.realSaveUnsettled'
                    : view.config &&
                        (reviewInBanner || (remote === 'failed' && !view.config.publishEligibility.allowed))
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
            {!rejected && detail && <s-paragraph>{detail}</s-paragraph>}
            {client.current?.hasPending() &&
              remote !== 'unsettled' &&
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
      {saveBusy && <s-banner tone="critical">{t('admin-shell:errors.shopifyBusy')}</s-banner>}
      {initial && adapter ? <PlacementEditor initial={initial} adapter={adapter} /> : loadFailure}
      {takeOff === 'asking' && (
        <TakeOffCustomizationDialog
          holdsFree={free.holdsFree}
          onClose={() => setTakeOff((previous) => (previous === 'asking' ? 'idle' : previous))}
          onConfirm={() => void takeOffCustomization()}
        />
      )}
    </div>
  );
}
export default withAdminLocale(SelectedProductContainer);
