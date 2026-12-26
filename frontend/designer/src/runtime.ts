import { ARTWORK_MAX_BYTES, artworkUploadMime } from '@insignia/contracts';
import { type CommitFailure, commitFailure } from './commit-failure';
import {
  buildCommitDesign,
  buildDraftDesign,
  canCommitDesign,
  type DesignerEvent,
  type DesignerState,
  designerReducer,
  hasDraftChanges,
  type UploadFailureReason,
} from './designer-state';
import type { Artwork, Design, PositionId } from './model';
import { portFailure } from './port-failure';

type UploadPhase = 'uploading' | 'processing';
function uploadFailure(
  error: unknown,
  phase?: UploadPhase,
): { reason: Exclude<UploadFailureReason, 'file-too-large' | 'unsupported-file-type'>; retryAfterSeconds?: number } {
  const { status, code, retryAfter, reason } = portFailure(error);
  // Neither a retry nor another file helps until the visitor window admits a new session.
  if (code === 'SESSION_RATE_LIMITED' || code === 'RATE_LIMITED')
    return {
      reason: code === 'RATE_LIMITED' ? 'rate-limited' : 'session-limited',
      ...(retryAfter ? { retryAfterSeconds: retryAfter } : {}),
    };
  if (status === 410) return { reason: 'artwork-expired' };
  if (phase === 'processing' && status === 422)
    return {
      reason:
        reason === 'DIMENSIONS_TOO_LARGE'
          ? 'dimensions-too-large'
          : reason === 'TOO_LARGE_TO_PROCESS'
            ? 'too-large-to-process'
            : 'inspection-rejected',
    };
  if (phase === 'processing') return { reason: 'processing-failed' };
  return { reason: phase === 'uploading' ? 'upload-failed' : 'read-failed' };
}

/** Waits before an expired preview is asked for again after a transient failure; then only the host's retry helps. */
const RENEWAL_BACKOFF_MS = [2_000, 8_000, 30_000];
/** Resolves after `ms`, or at once when aborted. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export interface UploadRequest {
  onProgress?: (phase: UploadPhase) => void;
  requestId: string;
  target: PositionId;
  signal: AbortSignal;
}
export interface CartRequest {
  onPreparing?: () => void;
  onMutating?: () => void;
  requestId: string;
  /** Separate from UI request identity; a connected adapter must preserve it on transport retries. */
  idempotencyKey: string;
  design: Design;
  /** The configuration (`ProductConfig.id`) whose choices `design` names: the host may know a newer one already. */
  configId?: string;
  artworks: readonly Artwork[];
  operation: 'added' | 'updated';
  signal: AbortSignal;
}
export interface CartReceipt {
  kind: 'applied';
  requestId: string;
  designId: string;
  operation: 'added' | 'updated';
  authority: 'local-preview' | 'shopify';
}
/**
 * Editing intent only; changing the viewed photo does not invalidate a quote. Neither does availability, which the
 * quote's own preparation refreshes: the server decides it for the selection.
 */
export const designerIntentKey = (state: DesignerState) =>
  JSON.stringify([
    state.editing,
    state.prints,
    state.quantities,
    state.rules.variantMatrix?.map((cell) => cell.variantId),
    state.productionChoices,
  ]);
export interface DesignerPorts {
  review?: { prepare(request: CartRequest): Promise<void | { expiresAt: string }> };
  artwork: {
    upload(file: File, request: UploadRequest): Promise<Artwork>;
    apply?(artwork: Artwork, request: UploadRequest): Promise<Artwork>;
    renew?(artwork: Artwork, request: UploadRequest): Promise<Artwork>;
    /** What this page shows may be behind: `apply` also runs for the artwork that a position already has. */
    alwaysApply?: boolean;
  };
  /** Resolve only after the requested cart application has been verified by the adapter. */
  cart: {
    commit(request: CartRequest): Promise<CartReceipt>;
    /** How many customized lines the cart has now, without those of design `requestId`. */
    otherLines?(request: { requestId: string; signal: AbortSignal }): Promise<number>;
  };
  /**
   * The unfinished design changed (#366). The host decides when to save its draft; the design ID is the one the
   * review and cart requests of this design use.
   */
  draft?: {
    changed(design: Design, configId?: string): void;
    /**
     * A design reported earlier is empty again, or back at its starting state (a cart line undone to the cart): what
     * was saved is no longer the buyer's design.
     */
    reverted(designId: string): void;
  };
}

export function matchesCartReceipt(
  value: unknown,
  request: Pick<CartRequest, 'requestId' | 'operation' | 'design'>,
): value is CartReceipt {
  if (!value || typeof value !== 'object') return false;
  return (
    'kind' in value &&
    value.kind === 'applied' &&
    'requestId' in value &&
    value.requestId === request.requestId &&
    'designId' in value &&
    value.designId === request.design.id &&
    'operation' in value &&
    value.operation === request.operation &&
    'authority' in value &&
    (value.authority === 'local-preview' || (value.authority === 'shopify' && Boolean(request.design.variants?.length)))
  );
}

/** Effects only. The reducer owns drafts, validation, undo and stale-result guards. */
export function createDesignerRuntime(
  ports: DesignerPorts,
  getState: () => DesignerState,
  dispatch: (event: DesignerEvent) => void,
  /**
   * Checking usually takes 2–4 s; past this the customer gets a retryable message instead of a spinner. Retry sends
   * the whole file again, so the limit leaves room for the upload client's own tries: two requests, each sent three
   * times with 10 s to answer and 7 s of waiting.
   */
  {
    processingTimeoutMs = 75_000,
    resumeDraftId,
  }: {
    processingTimeoutMs?: number;
    /** The saved draft behind "Continue your design?": continuing keeps editing it, without saving it again (#366). */
    resumeDraftId?: string;
  } = {},
) {
  const renewing = new Map<string, AbortController>();
  let reviewController: AbortController | undefined;
  let reviewing = false;
  /** The current commit controller belongs to a silent re-proposal of an expired displayed quote. */
  let refreshing = false;
  let preparedSignature: string | null = null;
  let preparedExpiresAt: string | undefined;
  /** What Shopify refused to add: its offer is gone, its prices still are the ones the buyer saw. */
  let refusedSignature: string | null = null;
  let uploadVersion = 0;
  let uploadController: AbortController | null = null;
  let commitController: AbortController | null = null;
  let attempt: { signature: string; designId: string; idempotencyKey: string; dispatched?: boolean } | null = null;
  /** One unfinished new design keeps one draft ID across edits and reviews (#366); an edited cart line uses its own. */
  let newDesignId = resumeDraftId ?? crypto.randomUUID();
  /** The last design reported to the host, and its ID; undefined while there is nothing saved to keep current. */
  let reported: { id: string; key: string } | undefined;
  let resuming = resumeDraftId !== undefined;
  /** Retry-After: no review or Add to cart is sent before this time, and Retry stays held until the timer runs. */
  let retryNotBefore = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  function fail(requestId: string, failure: CommitFailure) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryNotBefore = 0;
    dispatch({ type: 'cart-commit-failed', requestId, failure });
    if (!('waiting' in failure) || !failure.waiting || !failure.retryAfterSeconds) return;
    retryNotBefore = Date.now() + failure.retryAfterSeconds * 1000;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryNotBefore = 0;
      dispatch({ type: 'cart-commit-retry-ready' });
    }, failure.retryAfterSeconds * 1000);
  }
  function cancelUpload() {
    uploadVersion += 1;
    uploadController?.abort();
    uploadController = null;
    dispatch({ type: 'upload-canceled' });
  }
  function cancelRenewals() {
    for (const controller of renewing.values()) controller.abort();
    renewing.clear();
  }
  function cancelCommit() {
    commitController?.abort();
    commitController = null;
    reviewing = false;
    refreshing = false;
    dispatch({ type: 'cart-commit-canceled' });
  }
  const preparedExpired = () =>
    preparedSignature === designerIntentKey(getState()) &&
    !attempt?.dispatched &&
    !!preparedExpiresAt &&
    Date.parse(preparedExpiresAt) <= Date.now();
  async function commit(prepareOnly = false, refresh = false) {
    if (prepareOnly && !ports.review) return;
    // Add supersedes a silent refresh: the cart port re-proposes an expired quote itself.
    if (!prepareOnly && refreshing && commitController) {
      commitController.abort();
      commitController = null;
      reviewing = false;
      refreshing = false;
    }
    const observed = getState();
    const state = prepareOnly && observed.step === 1 ? { ...observed, step: 2 as const } : observed;
    if (commitController || !canCommitDesign(state) || Date.now() < retryNotBefore) return;
    const signature = designerIntentKey(state);
    const retryPreparation =
      prepareOnly && state.commit.kind === 'failed' && state.commit.preparation && !attempt?.dispatched;
    if (
      prepareOnly &&
      !retryPreparation &&
      preparedSignature === signature &&
      (attempt?.dispatched || !preparedExpiresAt || Date.parse(preparedExpiresAt) > Date.now())
    )
      return;
    if (!attempt || attempt.signature !== signature) {
      preparedSignature = refusedSignature = null;
      preparedExpiresAt = undefined;
      attempt = {
        signature,
        designId: state.editing ?? newDesignId,
        idempotencyKey: crypto.randomUUID(),
      };
    }
    const design = buildCommitDesign(state, attempt.designId);
    if (!design) return;
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    commitController = controller;
    refreshing = refresh;
    const request: CartRequest = {
      onMutating() {
        if (controller.signal.aborted || commitController !== controller) return;
        if (attempt) attempt.dispatched = true;
        reviewing = false;
        dispatch({ type: 'cart-mutation-started', requestId });
      },
      onPreparing() {
        if (controller.signal.aborted || commitController !== controller) return;
        if (attempt) attempt.dispatched = false;
        reviewing = true;
        dispatch({ type: 'cart-preparation-started', requestId });
      },
      requestId,
      idempotencyKey: attempt.idempotencyKey,
      design,
      ...(state.rules.product ? { configId: state.rules.product.id } : {}),
      artworks: state.artworks.map((artwork) => ({ ...artwork })),
      operation: state.editing ? 'updated' : 'added',
      signal: controller.signal,
    };
    reviewing = prepareOnly;
    reviewController?.abort();
    reviewController = controller;
    dispatch({
      type: 'cart-commit-requested',
      requestId,
      design: request.design,
      ...(prepareOnly ? { preparation: true } : {}),
      ...(refresh ? { refresh: true } : {}),
    });
    try {
      if (prepareOnly) {
        const presentation = await ports.review?.prepare(request);
        if (!controller.signal.aborted && commitController === controller) {
          preparedExpiresAt = presentation?.expiresAt;
          if (designerIntentKey(getState()) === signature) preparedSignature = signature;
          dispatch({ type: 'cart-commit-canceled' });
        }
        return;
      }
      if (attempt) attempt.dispatched = true;
      const receipt = await ports.cart.commit(request);
      if (controller.signal.aborted || commitController !== controller) return;
      if (!matchesCartReceipt(receipt, request)) throw new Error('Missing cart application receipt');
      attempt = null;
      // In the cart now, it is edited under this ID; another new design needs its own.
      if (design.id === newDesignId) newDesignId = crypto.randomUUID();
      // The cart line is now the starting state; only later edits are drafts.
      reported = undefined;
      resuming = false;
      dispatch({ type: 'cart-commit-succeeded', requestId, receipt });
    } catch (error) {
      if (!controller.signal.aborted && commitController === controller) {
        const failure = portFailure(error);
        if (!prepareOnly && failure.reviewRequired) {
          if (attempt) attempt.dispatched = false;
          preparedSignature = signature;
          preparedExpiresAt = failure.expiresAt;
          dispatch({ type: 'cart-review-renewed', requestId });
          return;
        }
        if (!prepareOnly && failure.code === 'CART_REJECTED') {
          // A definite refusal: the port dropped the accepted set, so Review and Add prepare afresh.
          if (attempt) attempt.dispatched = false;
          preparedSignature = null;
          refusedSignature = signature;
          fail(requestId, commitFailure(failure, false));
          return;
        }
        // REVIEW_REQUIRED at Add to cart (a committed decline or a plain 409) committed nothing: retire the
        // acceptance key, so Retry reviews the current terms again instead of resending the same acceptance.
        const reviewAgain =
          !prepareOnly && (failure.code === 'REVIEW_REQUIRED' || failure.acceptanceOutcome === 'declined');
        if (reviewAgain && attempt?.idempotencyKey === request.idempotencyKey) {
          attempt = null;
          preparedSignature = null;
        }
        fail(requestId, commitFailure(failure, prepareOnly || reviewing || reviewAgain));
      }
    } finally {
      if (commitController === controller) {
        commitController = null;
        reviewing = false;
        refreshing = false;
      }
    }
  }
  return {
    /** Report the design to the host when it holds something new worth keeping; the host debounces the save. */
    reportDraft() {
      const state = getState();
      if (!ports.draft || state.modal.kind === 'resume-draft' || state.completion) return;
      const id = state.editing ?? newDesignId;
      const design = hasDraftChanges(state) ? buildDraftDesign(state, id) : null;
      if (resuming) {
        // The continued design is its saved draft already.
        resuming = false;
        if (design) reported = { id, key: JSON.stringify(design) };
      }
      if (!design) {
        if (reported?.id === id) ports.draft.reverted(id);
        reported = undefined;
        return;
      }
      const key = JSON.stringify(design);
      if (reported?.id === id && reported.key === key) return;
      reported = { id, key };
      ports.draft.changed(design, state.rules.product?.id);
    },
    /** The buyer starts another design: it gets its own draft. */
    startNewDesign() {
      newDesignId = crypto.randomUUID();
      reported = undefined;
      resuming = false;
    },
    get reviewIntentId() {
      return attempt?.signature === designerIntentKey(getState()) ? attempt.idempotencyKey : undefined;
    },
    get reviewing() {
      return reviewing;
    },
    get expired() {
      return preparedExpired();
    },
    get prepared() {
      return (
        preparedSignature === designerIntentKey(getState()) &&
        (attempt?.dispatched || !preparedExpiresAt || Date.parse(preparedExpiresAt) > Date.now())
      );
    },
    /** The prices of this design are known, although a next Add may have to ask for a new offer first. */
    get priced(): boolean {
      return this.prepared || refusedSignature === designerIntentKey(getState());
    },
    cancelUpload,
    cancelCommit,
    cancelPreparation() {
      reviewController?.abort();
      reviewController = undefined;
      if (reviewing) cancelCommit();
    },
    cancel() {
      cancelUpload();
      reviewController?.abort();
      reviewController = undefined;
      cancelCommit();
      cancelRenewals();
    },
    cancelRenewals,
    async renew(artwork: Artwork) {
      const renewPreview = ports.artwork.renew;
      if (!renewPreview || renewing.has(artwork.id)) return false;
      const controller = new AbortController();
      renewing.set(artwork.id, controller);
      const expectedExpiry = artwork.previewExpiresAt;
      dispatch({ type: 'artwork-preview-expired', id: artwork.id, expectedExpiry });
      const current = () =>
        !controller.signal.aborted &&
        getState().artworks.find((entry) => entry.id === artwork.id)?.previewExpiresAt === expectedExpiry;
      try {
        for (let failures = 0; current(); failures++) {
          try {
            const fresh = await renewPreview(artwork, {
              target: getState().active ?? getState().rules.positions[0]?.id ?? '',
              requestId: crypto.randomUUID(),
              signal: controller.signal,
            });
            if (
              !current() ||
              fresh.id !== artwork.id ||
              !fresh.url ||
              !Number.isFinite(fresh.width) ||
              !Number.isFinite(fresh.height) ||
              fresh.width <= 0 ||
              fresh.height <= 0 ||
              !fresh.previewExpiresAt ||
              !Number.isFinite(Date.parse(fresh.previewExpiresAt)) ||
              Date.parse(fresh.previewExpiresAt) <= Date.now()
            )
              return false;
            dispatch({ type: 'artwork-preview-refreshed', artwork: fresh, expectedExpiry });
            return true;
          } catch (error) {
            if (!current()) return false;
            const { status, retryAfter = 0 } = portFailure(error);
            if (status === 403 || status === 404 || status === 410) {
              dispatch({ type: 'artwork-unavailable', id: artwork.id, expectedExpiry });
              return false;
            }
            const backoff = RENEWAL_BACKOFF_MS[failures];
            // A longer Retry-After than the last wait (an exhausted quota) is not worth holding a timer for.
            if (backoff === undefined || retryAfter * 1000 > 30_000) return false;
            await pause(Math.max(backoff, retryAfter * 1000), controller.signal);
          }
        }
        return false;
      } finally {
        if (renewing.get(artwork.id) === controller) renewing.delete(artwork.id);
      }
    },
    /** `reload`: the artwork's image failed to load, so its URL is replaced even when it has not expired. */
    async apply(artworkId: string, target: PositionId, reload = false) {
      const artwork = getState().artworks.find((artwork) => artwork.id === artworkId);
      if (!artwork || !ports.artwork.apply) return;
      if (
        !reload &&
        !ports.artwork.alwaysApply &&
        getState().prints.find((print) => print.id === target)?.artworkId === artworkId &&
        artwork.url &&
        (!artwork.previewExpiresAt || Date.parse(artwork.previewExpiresAt) > Date.now())
      ) {
        dispatch({ type: 'artwork-applied', positionId: target, artworkId });
        return;
      }
      cancelUpload();
      const token = Math.max(uploadVersion + 1, getState().uploadVersion + 1);
      uploadVersion = token;
      const controller = new AbortController();
      uploadController = controller;
      const started: DesignerEvent = { type: 'upload-started', token, target };
      if (designerReducer(getState(), started) === getState()) {
        uploadController = null;
        return;
      }
      dispatch(started);
      if (reload)
        dispatch({ type: 'artwork-preview-expired', id: artworkId, expectedExpiry: artwork.previewExpiresAt });
      try {
        const applied = await ports.artwork.apply(artwork, {
          target,
          requestId: crypto.randomUUID(),
          signal: controller.signal,
        });
        if (controller.signal.aborted || token !== uploadVersion) return;
        if (
          applied.id !== artwork.id ||
          !applied.url ||
          !Number.isFinite(applied.width) ||
          !Number.isFinite(applied.height) ||
          applied.width <= 0 ||
          applied.height <= 0
        )
          throw new Error('Invalid applied artwork');
        dispatch({ type: 'upload-succeeded', token, target, artwork: applied });
      } catch (error) {
        if (!controller.signal.aborted && token === uploadVersion)
          dispatch({ type: 'upload-failed', token, target, ...uploadFailure(error) });
      } finally {
        if (uploadController === controller) uploadController = null;
      }
    },
    async upload(file: File, target: PositionId) {
      cancelUpload();
      const token = Math.max(uploadVersion + 1, getState().uploadVersion + 1);
      uploadVersion = token;
      if (!artworkUploadMime(file) || file.size > ARTWORK_MAX_BYTES) {
        dispatch({
          type: 'upload-rejected',
          token,
          target,
          fileName: file.name,
          reason: file.size > ARTWORK_MAX_BYTES ? 'file-too-large' : 'unsupported-file-type',
        });
        return;
      }
      const controller = new AbortController();
      uploadController = controller;
      const started: DesignerEvent = { type: 'upload-started', token, target, fileName: file.name };
      if (designerReducer(getState(), started) === getState()) {
        uploadController = null;
        controller.abort();
        return;
      }
      dispatch(started);
      let phase: UploadPhase | undefined;
      let checkTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const artwork = await ports.artwork.upload(file, {
          target,
          requestId: `upload-${token}`,
          signal: controller.signal,
          onProgress(next) {
            if (controller.signal.aborted || token !== uploadVersion) return;
            phase = next;
            dispatch({ type: 'upload-progress', token, target, phase: next });
            if (next === 'processing' && checkTimer === undefined)
              checkTimer = setTimeout(() => {
                if (controller.signal.aborted || token !== uploadVersion) return;
                controller.abort();
                dispatch({ type: 'upload-failed', token, target, reason: 'processing-timeout' });
              }, processingTimeoutMs);
          },
        });
        if (controller.signal.aborted || token !== uploadVersion) return;
        if (
          !artwork.id ||
          !artwork.url ||
          !Number.isFinite(artwork.width) ||
          !Number.isFinite(artwork.height) ||
          !(artwork.width > 0) ||
          !(artwork.height > 0)
        )
          throw new Error('Invalid artwork result');
        dispatch({ type: 'upload-succeeded', token, target, artwork });
      } catch (error) {
        if (!controller.signal.aborted && token === uploadVersion)
          dispatch({
            type: 'upload-failed',
            token,
            target,
            ...uploadFailure(error, phase),
          });
      } finally {
        clearTimeout(checkTimer);
        if (uploadController === controller) uploadController = null;
      }
    },
    /** Visible-tab return: re-propose an expired displayed quote once, without a busy state. */
    refreshExpired() {
      if (
        !ports.review ||
        commitController ||
        getState().commit.kind !== 'idle' ||
        !preparedExpired() ||
        !canCommitDesign(getState())
      )
        return false;
      void commit(true, true);
      return true;
    },
    commit,
  };
}
