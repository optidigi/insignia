/** Selected product editor presentation. Persistence/host effects are supplied by its composition. */

import {
  type EditorMethod,
  type EditorProductImage,
  type MethodDraftBinding,
  minimumRectSize,
} from '@insignia/contracts';
import { centimetres } from '@insignia/visualizer/fit';
import { printAreaMm } from '@insignia/visualizer/geometry';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import AdminMenuButton from '../components/AdminMenuButton.tsx';
import AdminResourceName from '../components/AdminResourceName.tsx';
import AdminSaveBar, { productSaveBarId } from '../components/AdminSaveBar.tsx';
import AdminTruncatedLabel from '../components/AdminTruncatedLabel.tsx';
import CustomerPreviewFix from '../components/CustomerPreviewFix.tsx';
import { DecimalField } from '../components/DecimalField.tsx';
import Dialog from '../methods/method-dialog.tsx';
import { priceIn } from '../methods/method-workflow-prices.mts';
import { calibrationMatchesImage, placementCalibrationSchema } from '../placement/placement-calibration.mts';
import { placementColor } from '../placement/placement-canvas-tools.mts';
import type { CustomerPreviewFailure, CustomerPreviewOptions } from '../placement/placement-customer-preview.mts';
import { placementDraftEqual, usePlacementDraft } from '../placement/placement-draft.mts';
import { type LinkedPhotos, mainPhotoGroupKey, withLinkedPhotos } from '../placement/placement-linked-photos.mts';
import {
  PlacementImageScale,
  PlacementMeasurementControls,
  PlacementMeasurementOffer,
} from '../placement/placement-measurement.tsx';
import PlacementMethodManager from '../placement/placement-method-manager.tsx';
import type { PriceTarget } from '../placement/placement-method-manager-state.mts';
import PlacementMethodSettings from '../placement/placement-method-settings.tsx';
import { useOutlineSort } from '../placement/placement-outline-sort.mts';
import {
  closedPlacementPhotoPicker,
  confirmPlacementPhotoPicker,
  nextUnassignedPhotoGroup,
  placementPhotoPickerReducer,
} from '../placement/placement-photo-assignment.mts';
import { photoLoadReducer } from '../placement/placement-photo-load.mts';
import type { PlacementSetupCopyPorts } from '../placement/placement-setup-copy-dialog.tsx';
import PlacementSetupCopyDialog from '../placement/placement-setup-copy-dialog.tsx';
import PlacementSizeSettings from '../placement/placement-size-settings.tsx';
import {
  type PlacementVariantEditorSelection,
  parsePlacementVariantEditorSelection,
  placementVariantEditorSelectionKey,
  resolvePlacementVariantEditorSelection,
  serializePlacementVariantEditorSelection,
} from '../placement/placement-variant-editor-selection.mts';
import VariantPhotoPanel, { VariantPhotoSelector } from '../placement/placement-variant-photo-panel.tsx';
import {
  confirmVariantPhotoAlignment,
  getVariantPhotoGroups,
  pruneVariantPhotoAssignments,
  recheckChangedAreas,
  resetVariantPhotoPlacementRect,
  resolveVariantPhotoView,
  setVariantPhotoImage,
  setVariantPhotoPlacementRect,
} from '../placement/placement-variant-photos.mts';
import PlacementViewImageDialog from '../placement/placement-view-image-dialog.tsx';
import PlacementCanvas, { type CanvasDrawFailure } from '../placement/placement-workflow-canvas.tsx';
import {
  addPlacement,
  addViewsFromImages,
  canonicalPlacementDecimals,
  clampPlacementRect,
  cloneProductView,
  copyPlacementToView,
  duplicateProductPlacement,
  type EditorPlacement,
  type EditorView,
  locateOutlineItem,
  moveEditorItem,
  moveEditorItemTo,
  movementRectContainsPlacementRect,
  nextItemName,
  type OutlineItem,
  type PlacementProduct,
  type PlacementRect,
  type PlacementValidationError,
  validatePlacementProduct,
  withView,
} from '../placement/placement-workflow-model.mts';
import {
  initialPlacementDialogState,
  initialPlacementWorkspaceState,
  measurementErrorReason,
  placementDialogReducer,
  placementDialogTargetMatches,
  placementWorkspaceReducer,
} from '../placement/placement-workflow-state.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { isShopifyBusy } from '../shared/admin-request.ts';
import { configRejectionFrom } from '../shared/config-rejection.ts';
import {
  canonicalDecimalText,
  parseDecimalNumber,
  percentFraction,
  percentText,
  rememberShownPercent,
  type ShownPercents,
} from '../shared/decimal-input.mts';
import { hostToast } from '../shared/host-toast.ts';
import { leavePage } from '../shared/leave-page.ts';
import { logoLaterSetting } from '../shared/plan-features.js';
import { productsReturnPath } from '../shared/products-return-path.ts';
import { goToControl, scrollInPage } from '../shared/scroll-in-page.ts';

import ProductPhotoRemovedNotice, { UploadedPhotoGoneNotice } from './product-photo-removed.tsx';
import { publishIssueStep } from './publish-issue-step.ts';
import RemoveSetupDialog from './remove-setup.tsx';
import type { PlacementMethodCatalog } from './selected-method-choices.ts';
import { importPlacementMethods } from './selected-method-choices.ts';
import { canonicalBindingPrices, hasOwnPrice } from './selected-product-bindings.ts';
import {
  outlineProblemText,
  type PlacementIssueReason,
  type PlacementNotice,
  placementIssueProblem,
  placementNoticeText,
} from './selected-product-notices.ts';
import {
  outlineProblems,
  type PlacementPublicationIssue,
  type PlacementPublicationState,
  type PlacementPublishResult,
  placementPublicationIssues,
} from './selected-product-publication.ts';
import ProductPublishDialog from './selected-product-publish-dialog.tsx';
import { sameAsPublished } from './selected-product-view.ts';

/** Typed decimal text as a number; NaN keeps schema checks failing for text the shared parser rejects. */
const decimalOrNaN = (text: string): number => parseDecimalNumber(text) ?? Number.NaN;
type MethodBindings = Record<string, MethodDraftBinding>;
type EditorSnapshot = { product: PlacementProduct; bindings: MethodBindings };
/** Hears what an earlier save, whose answer never came, turned out to have stored. */
type SettledEarlier = (stored: EditorSnapshot) => void;
export type ProductPublicationResult =
  | PlacementPublishResult
  | { status: 'pending' }
  | { status: 'retry-required' }
  | { status: 'rejected' }
  | { status: 'changed'; product: PlacementProduct };
export interface ProductEditorAdapter {
  /** The photos Shopify links to the product's variants. */
  linkedPhotos?: LinkedPhotos;
  kind: 'demo' | 'production';
  currency: string;
  selectionScope: string;
  readOnly?: boolean;
  /** The product's status in Shopify; shoppers cannot see a draft or archived product. */
  shopifyStatus?: string;
  /** Checkout can sell to companies (Shopify B2B) at their own prices. */
  companyPrices?: boolean;
  hasPublished?: boolean;
  setupCopyAllowed?: boolean;
  /** The plan is known and lacks setup copying, so the disabled action names Insignia Pro. */
  setupCopyUpgrade?: boolean;
  /** Whether the plan includes orders without artwork; null or omitted while unknown. */
  logoLaterAllowed?: boolean | null;
  publicationBlocked?: boolean;
  /** Why publishing isn't possible yet, in words, while a new store is still being set up. */
  publicationWait?: string;
  /** Finds out about that wait before a first publish; `publicationWait` then says it. Absent once nothing can wait. */
  checkPublicationWait?(): Promise<void>;
  publicationFailed?: boolean;
  /** A publish request ended without an answer and is being followed until it settles. */
  publicationProgressing?: boolean;
  /** The publication stopped in a state only operator review can resolve. */
  publicationNeedsReview?: boolean;
  /** Asks the merchant to take customization off the published product; absent without edit rights or while there is
   * nothing to take off. */
  takeOff?(): void;
  /** The product has a setup that this merchant may remove. */
  removable?: boolean;
  /** Its customization is in effect in the store, so removing the setup takes that off first. */
  live?: boolean;
  /** The merchant already chose to leave the changes on this page. */
  leaving?(): boolean;
  /** Reads the publication again, after something else changed it. */
  recheckPublication?(): void;
  /** Every product the plan includes is in use, so publishing this one is refused. */
  planFull?: {
    /** How many products the plan includes; all are in use. Undefined while Billing isn't read. */
    places: number | undefined;
    /** Reads the plan and the choice again. */
    recheck(): void;
    /** Opens the window for choosing products; absent when this merchant can't. */
    choose?(): void;
  };
  /** Where this draft uses a photo that is gone from Shopify, if it does. */
  removedPhotoStep?(product: PlacementProduct): PlacementPublicationIssue | undefined;
  /** The live setup shows such a photo, whatever this draft uses. */
  livePhotoRemoved?: boolean;
  /** The missing photos, by the key of their publish problem, that were an upload that is no longer stored. */
  goneUploads?: ReadonlySet<string>;
  /** The listed photos that are gone from Shopify, so they cannot be chosen again. */
  removedPhotoIds?(product: Pick<PlacementProduct, 'images'>): ReadonlySet<string>;
  /** The views shoppers can customize now. */
  liveViewIds?: ReadonlySet<string>;
  /** How many publishes went live after the publish request itself had ended without saying so. */
  publishedLater?: number;
  productChanging?(previous: PlacementProduct, next: PlacementProduct): PlacementProduct;
  reviews?: { methodId: string; name: string }[];
  reviewMethod?(product: PlacementProduct, methodId: string, decision: 'keep' | 'remove'): PlacementProduct;
  publicationIssues?(product: PlacementProduct): PlacementPublicationIssue[];
  saveIssues?(product: PlacementProduct): PlacementPublicationIssue[];
  publication: PlacementPublicationState | null;
  settled?: PlacementProduct;
  editor?: { current: ProductEditorHandle | null };
  revision(): number;
  /** A write whose outcome is unknown. */
  pending(): boolean;
  /** That write is this page's own save: the merchant goes on editing, and the next save or publish settles it. */
  unsettledSave?(): boolean;
  /** Makes sure that save can no longer arrive; resolves with the stored draft, for Discard. */
  abandonSave?(): Promise<PlacementProduct>;
  getBindings?(): MethodBindings;
  /** The draft this publish's own save stored before the publish was refused; null when it stored none. */
  savedByRefusedPublish?(): PlacementProduct | null;
  restoreBindings?(bindings: MethodBindings): void;
  // biome-ignore lint/suspicious/noConfusingVoidType: implementations may resolve with nothing; `undefined` would reject them at the type level.
  save(product: PlacementProduct, settledEarlier?: SettledEarlier): Promise<PlacementProduct | void>;
  publish(
    product: PlacementProduct,
    expectedRevision: number,
    settledEarlier?: SettledEarlier,
  ): Promise<ProductPublicationResult>;
  loadMethods(signal: AbortSignal): Promise<PlacementMethodCatalog>;
  /** "Add method" creates a library method, available on every product. Retries reuse `id` and `key`. */
  createMethod(input: { id: string; key: string; name: string }): Promise<EditorMethod>;
  copyPorts: PlacementSetupCopyPorts;
  upload?(image: EditorProductImage): Promise<EditorProductImage>;
  /** Opens the product's page in the store. `live`: shoppers have exactly this setup. Absent for a gift card, which
   * can't be sold customized. */
  preview?(
    product: PlacementProduct,
    live: boolean,
    onError: (reason: CustomerPreviewFailure) => void,
    options: CustomerPreviewOptions,
  ): void;
  methodsApplied?(
    placementId: string,
    change: Pick<EditorPlacement, 'methodIds' | 'sizes'>,
    choices: EditorMethod[],
    editedIds: string[],
    editedCells: { sizeId: string; methodId: string }[],
    followed: PriceTarget[],
  ): void;
  /** The method's price that this product can follow, if there is one. */
  methodPrice?(methodId: string): string | null;
  priceEdited?(placementId: string, sizeId: string, methodId: string, amount: string): void;
}

/** `unsaved`: something here is unsaved or open. `later`: only for the moment, as during a drag or a write. */
export type NotReplaceable = 'unsaved' | 'later';
/** Lets the host replace the shown draft with a newer one that another tab saved. */
export interface ProductEditorHandle {
  /** Null when nothing here would be lost. */
  notReplaceable(): NotReplaceable | null;
  replace(product: PlacementProduct): void;
}

type PlacementOutlineItem = Extract<OutlineItem, { kind: 'placement' }>;
const uid = () => crypto.randomUUID();

/** Long enough to read a sentence; the host toast and the in-page fallback use the same time. */
const FEEDBACK_MS = 8000;
// Shopify's toast sits above its own bottom bar; the in-page banner is only the fallback without a host.

// Names update the draft as you type. Enter finishes this field, not the whole configuration.
function finishNameEdit(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  const input = event.composedPath().find((target) => target instanceof HTMLInputElement);
  if (input instanceof HTMLInputElement) input.blur();
}

/**
 * Problems that block saving. Incomplete setup is a valid draft; input errors such as invalid dimensions still block.
 */
function draftSaveProblems(product: PlacementProduct, currency: string): Record<string, PlacementValidationError> {
  const problems: Record<string, PlacementValidationError> = validatePlacementProduct(product, priceIn(currency));
  return Object.fromEntries(
    Object.entries(problems).filter(
      ([key]) =>
        !key.endsWith('.widthCm') &&
        !key.endsWith('.heightCm') &&
        key !== 'views' &&
        !key.endsWith('.placements') &&
        !key.endsWith('.methods') &&
        !key.endsWith('.sizes') &&
        !key.endsWith('.unavailable'),
    ),
  );
}

export function PlacementEditor({ initial, adapter }: { initial: PlacementProduct; adapter: ProductEditorAdapter }) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const [writeBusy, setWriteBusy] = useState(false);
  const [checkingWait, setCheckingWait] = useState(false);
  const writeBusyRef = useRef(false);
  /** The product together with its prices' origin, which the adapter owns: they are edited, saved and undone as one. */
  const snapshot = (product: PlacementProduct): EditorSnapshot => ({
    product,
    bindings: adapter.getBindings?.() ?? {},
  });
  const { draft, latestDraft, changeDraft, editDraft, startUndoStep, endUndoStep } = usePlacementDraft(() =>
    snapshot(initial),
  );
  const { product } = draft.current;
  /** An earlier save turned out as stored: comparison and Discard go by it, and the newer edits stay. */
  const settledEarlier: SettledEarlier = (stored) => changeDraft({ type: 'saved', saved: stored });
  /** Nothing can change while a write may still be publishing, or belongs to an earlier page. */
  const locked = () => adapter.pending() && !adapter.unsettledSave?.();
  function adoptSettled(settled: PlacementProduct) {
    changeDraft({ type: 'adopted', confirmed: snapshot(settled) });
    shownPositions.current.clear();
  }
  /** The settled draft that `replace` already showed: a later edit must stay. */
  const replacedWith = useRef<PlacementProduct | null>(null);
  useEffect(() => {
    if (!adapter.settled || adapter.settled === replacedWith.current) return;
    if (!writeBusyRef.current && !adapter.pending()) {
      adoptSettled(adapter.settled);
      return;
    }
    changeDraft({ type: 'saved', saved: snapshot(adapter.settled) });
  }, [adapter.settled]);
  // Before paint: the host's own banner changes in the same render, and must not show beside the earlier status.
  useLayoutEffect(() => {
    setPublication(adapter.publication);
  }, [adapter.publication]);
  const [publication, setPublication] = useState(adapter.publication);
  const [historyNotice, setHistoryNotice] = useState<'change-undone' | 'change-redone' | null>(null);
  const interactionTargetRevision = useRef(0);
  const selectedViewId = useRef(initial.views[0]?.id ?? '');
  const photoSessionGuard = useRef({ sessionId: '', pickerRevision: -1 });
  const claimedPhotoSubmissions = useRef(new Set<string>());
  const claimedMethodCommits = useRef(new Set<string>());
  const [photoPicker, dispatchPhotoPicker] = useReducer(placementPhotoPickerReducer, closedPlacementPhotoPicker);
  /** The product or the selected view changed under an open photo picker or Method dialog. */
  function invalidatePhotoPickerContext() {
    interactionTargetRevision.current += 1;
    const staleSessionId = photoSessionGuard.current.sessionId;
    photoSessionGuard.current = { sessionId: '', pickerRevision: -1 };
    dispatchPhotoPicker({
      type: 'context-invalidated',
      productId: latestDraft().current.product.id,
      viewId: selectedViewId.current,
      targetRevision: interactionTargetRevision.current,
    });
    if (staleSessionId) dispatchPhotoPicker({ type: 'closed', sessionId: staleSessionId });
  }
  /** Product edits are refused while read-only or while a save or publication is in flight. */
  function editsRefused() {
    return !!adapter.readOnly || writeBusyRef.current || locked();
  }
  /** Returns false when the change was refused or changed nothing. */
  function setProduct(
    change: PlacementProduct | ((current: PlacementProduct) => PlacementProduct),
    origin: 'editor' | 'photo-picker' = 'editor',
  ): boolean {
    if (editsRefused()) return false;
    const current = latestDraft().current.product;
    const changed = pruneVariantPhotoAssignments(typeof change === 'function' ? change(current) : change);
    let next = recheckChangedAreas(current, changed);
    next = adapter.productChanging?.(current, next) ?? next;
    if (!editDraft(snapshot(next))) return false;
    if (origin === 'editor') invalidatePhotoPickerContext();
    else interactionTargetRevision.current += 1;
    return true;
  }
  /** A write the server accepted: its product is shown, and is what the save bar compares with from now on. */
  function settleWritten(written: PlacementProduct) {
    setProduct(written);
    changeDraft({ type: 'saved', saved: { product: written, bindings: latestDraft().current.bindings } });
  }
  const requestedSelection = new URLSearchParams(location.search);
  const initialPhotoGroups = getVariantPhotoGroups(initial);
  const selectionExample = adapter.selectionScope;
  const selectionStorageKey = placementVariantEditorSelectionKey(selectionExample, initial.id);
  let savedEditorSelection = null;
  if (initialPhotoGroups.length > 0) {
    try {
      savedEditorSelection = parsePlacementVariantEditorSelection(window.sessionStorage.getItem(selectionStorageKey));
    } catch {
      savedEditorSelection = null;
    }
  }
  const mainPhotoGroups = useMemo(
    () => new Map(initial.views.map(({ id }) => [id, mainPhotoGroupKey(initial, id)])),
    [],
  );
  const initialEditorSelection = resolvePlacementVariantEditorSelection({
    views: initial.views.map((item) => ({
      id: item.id,
      placementIds: item.placements.map((placement) => placement.id),
      mainAppearanceKey: mainPhotoGroups.get(item.id),
    })),
    appearanceKeys: initialPhotoGroups.map((group) => group.key),
    saved: savedEditorSelection,
    requestedViewId: requestedSelection.get('view'),
    requestedPlacementId: requestedSelection.get('placement'),
    hasExplicitViewOrPlacement: requestedSelection.has('view') || requestedSelection.has('placement'),
  });
  const initialView = initial.views.find((item) => item.id === initialEditorSelection.viewId);
  const [viewId, setViewIdState] = useState(initialEditorSelection.viewId);
  const [selectedId, setSelectedIdState] = useState<string | null>(initialEditorSelection.placementId);
  selectedViewId.current = viewId;
  const editorSelectionRef = useRef<PlacementVariantEditorSelection>(initialEditorSelection);
  const selections = useRef(
    new WeakMap<PlacementProduct, { viewId: string; selectedId: string | null; appearanceKey: string | null }>(),
  );
  const [dialog, dispatchDialog] = useReducer(placementDialogReducer, initialPlacementDialogState);
  const methodDialog = dialog.kind === 'method-manager' ? dialog : null;
  const publishReview = dialog.kind === 'publish' ? dialog : null;
  const production = adapter.kind === 'production';
  useEffect(() => {
    if (
      dialog.kind === 'publish' &&
      dialog.error === 'pending' &&
      !adapter.pending() &&
      (adapter.publicationFailed || adapter.publication?.published)
    ) {
      dispatchDialog({ type: 'dialog-closed', id: dialog.id });
      if (adapter.publicationFailed) setNotice({ kind: 'message', reason: 'publish-failed' });
    } else if (dialog.kind === 'publish' && dialog.error === 'pending' && adapter.publicationNeedsReview)
      dispatchDialog({ type: 'dialog-closed', id: dialog.id });
  }, [adapter.publication, adapter.publicationNeedsReview]);
  const hiddenInShopify = adapter.shopifyStatus === 'DRAFT' || adapter.shopifyStatus === 'ARCHIVED';
  const publishSucceeded = {
    kind: 'message',
    reason: hiddenInShopify ? 'publish-succeeded-not-active' : 'publish-succeeded',
  } as const;
  // The count outlives this editor: one mounted again after a reload has nothing new to confirm.
  const confirmedPublishes = useRef(adapter.publishedLater);
  useEffect(() => {
    if (adapter.publishedLater === confirmedPublishes.current) return;
    confirmedPublishes.current = adapter.publishedLater;
    setNotice(publishSucceeded);
  }, [adapter.publishedLater]);
  const removing = dialog.kind === 'remove' ? dialog.target : null;
  const removingOrigin = dialog.kind === 'remove' ? dialog.origin : 'outline';
  const leaving = dialog.kind === 'leave' ? dialog.href : null;
  const discarding = dialog.kind === 'discard';
  const copyingSetup = dialog.kind === 'copy-setup' ? dialog.source : null;
  const copySource = dialog.kind === 'copy-placement' ? dialog.source : null;
  const copyTarget = dialog.kind === 'copy-placement' ? dialog.targetViewId : '';
  const methodDraft = methodDialog?.draft ?? null;
  const [workspace, dispatchWorkspace] = useReducer(placementWorkspaceReducer, initialPlacementWorkspaceState);
  const workspaceMode = workspace.mode;
  const preview = workspaceMode.kind === 'size-preview';
  const previewSizeId = workspaceMode.kind === 'size-preview' ? workspaceMode.sizeId : '';
  const drawing =
    workspaceMode.kind === 'drawing-placement' ||
    (workspaceMode.kind === 'movement-edit' && workspaceMode.phase === 'drawing');
  const drawingTarget = workspaceMode.kind === 'movement-edit' ? 'movement' : 'placement';
  const movementEditing = workspaceMode.kind === 'movement-edit';
  const movementDraft = workspaceMode.kind === 'movement-edit' ? workspaceMode.draft : null;
  const movementError = workspaceMode.kind === 'movement-edit' ? workspaceMode.error : null;
  const movementErrorText = movementError
    ? translateUi('editor:canvas.drawFeedback.movement-must-contain-artwork')
    : '';
  const calibrationEditing = workspaceMode.kind === 'measuring';
  const measurementLine = workspaceMode.kind === 'measuring' ? workspaceMode.line : null;
  const measurementCoordinates = workspaceMode.kind === 'measuring' && workspaceMode.coordinatesOpen;
  const groupAreaEditing = workspaceMode.kind === 'group-area-edit';
  const [expandedCanvas, setExpandedCanvas] = useState(false);
  const [outlineHidden, setOutlineHidden] = useState(false);
  const [wideEditor, setWideEditor] = useState(() => matchMedia('(min-width: 1181px)').matches);
  const [phoneEditor, setPhoneEditor] = useState(() => matchMedia('(max-width: 800px)').matches);
  const [geometryInput, setGeometryInput] = useState<{
    viewId: string;
    placementId: string;
    key: 'centerX' | 'centerY' | 'width' | 'height';
    value: string;
  } | null>(null);
  const shownPositions = useRef<ShownPercents>(new Map());
  const [panel, setPanel] = useState<'placements' | 'settings'>('placements');
  const [expandedViews, setExpandedViews] = useState<string[]>(initialView ? [initialView.id] : []);
  const [outlineQuery, setOutlineQuery] = useState('');
  const [expandedMethodIds, setExpandedMethodIds] = useState<string[]>([]);
  const [notice, setNotice] = useState<PlacementNotice>(null);
  // Short confirmations of the merchant's own action go to the toast, so nothing moves the form under the pointer (#1025).
  const feedback =
    notice?.kind === 'message' &&
    (notice.reason === 'draft-saved' ||
      notice.reason === 'changes-discarded' ||
      notice.reason === 'publish-succeeded' ||
      notice.reason === 'publish-succeeded-not-active');
  const noticeText = placementNoticeText(notice, product, translateUi, adapter.kind === 'production');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [removingSetup, setRemovingSetup] = useState(false);
  const noticeBanner = notice && !(feedback && hostToast()) && (
    <div class={`placement-notice${feedback ? ' is-feedback' : ''}`}>
      <s-banner tone={Object.keys(errors).length ? 'critical' : feedback ? 'success' : 'info'}>
        {noticeText}
        {notice.kind === 'customer-preview-failed' && <CustomerPreviewFix reason={notice.reason} />}
      </s-banner>
    </div>
  );
  const addingView = photoPicker.status === 'editing';
  const variantImageTargets =
    addingView && photoPicker.intent === 'assign-variant-groups' ? photoPicker.groupKeys : null;
  const imageProcessing = addingView && photoPicker.processing;
  const [activePhotoGroup, setActivePhotoGroupState] = useState<string | null>(initialEditorSelection.appearanceKey);
  selections.current.set(product, { viewId, selectedId, appearanceKey: activePhotoGroup });
  const [alignmentFocusRequested, setAlignmentFocusRequested] = useState(false);
  const [photoLoads, dispatchPhotoLoad] = useReducer(photoLoadReducer, {});
  const endedThumbnails = useRef<Parameters<typeof dispatchPhotoLoad>[0][]>([]);
  function photoLoadStatus(url: string, failed: boolean, source: 'thumbnail' | 'canvas' = 'thumbnail') {
    // A smaller copy that loads says nothing about the full photo that failed on the canvas.
    if (!failed && source === 'thumbnail' && url === canvasView?.imageUrl && photoLoads[url]?.status === 'failed')
      return;
    const load = { type: failed ? ('failed' as const) : ('ready' as const), url };
    if (source === 'canvas') {
      // The full photo has the last word over a thumbnail that is still waiting here.
      endedThumbnails.current = endedThumbnails.current.filter((ended) => ended.url !== url);
      dispatchPhotoLoad(load);
      return;
    }
    // Hundreds of thumbnails can load at once: draw the editor once for those that end together.
    endedThumbnails.current.push(load);
    if (endedThumbnails.current.length > 1) return;
    setTimeout(() => {
      for (const ended of endedThumbnails.current.splice(0)) dispatchPhotoLoad(ended);
    }, 100);
  }
  function imageLoadIssues(candidate: PlacementProduct): PlacementPublicationIssue[] {
    const groups = getVariantPhotoGroups(candidate);
    return groups.flatMap((group) =>
      candidate.views.flatMap((item) => {
        const resolved = resolveVariantPhotoView(candidate, item.id, group.key, groups);
        const status = photoLoads[resolved.view.imageUrl]?.status;
        return status === 'failed' || status === 'retrying'
          ? [
              {
                key: `variantPhotos.${item.id}.${group.key}.load`,
                reason: status === 'retrying' ? 'image-loading' : 'image-unavailable',
                viewId: item.id,
                groupKey: group.key,
              },
            ]
          : [];
      }),
    );
  }
  const [pickerImages, setPickerImages] = useState(initial.images);
  const removedPhotos = adapter.removedPhotoIds?.({ images: pickerImages });
  const [interactionRevision, setInteractionRevision] = useState(0);
  const main = useRef<HTMLDivElement>(null);
  const view = product.views.find((item) => item.id === viewId) ?? product.views[0];
  const placement = view?.placements.find((item) => item.id === selectedId);
  const logoLater = logoLaterSetting(adapter.logoLaterAllowed ?? null, !!placement?.logoLaterAllowed);
  const planLink = useRef<HTMLElement | null>(null);
  /** Turning the downgraded setting off disables the focused switch, so focus moves to the plan link. */
  const focusPlanLink = useRef(false);
  useEffect(() => {
    if (!focusPlanLink.current || logoLater !== 'upgrade') return;
    focusPlanLink.current = false;
    planLink.current?.focus();
  });
  const photoGroups = getVariantPhotoGroups(product);
  const nextPhotoTarget =
    variantImageTargets?.length === 1 && view
      ? nextUnassignedPhotoGroup(product, view.id, variantImageTargets[0] ?? '')
      : undefined;
  const photoGroupSignature = photoGroups.map((group) => group.key).join('|');
  const activePhoto = photoGroups.find((group) => group.key === activePhotoGroup);
  const photoView = view ? resolveVariantPhotoView(product, view.id, activePhoto?.key) : null;
  const canvasView = photoView?.view ?? view;
  const canvasPhotoLoad = canvasView && photoLoads[canvasView.imageUrl];
  /** The full photo the canvas shows; a thumbnail loads a smaller copy of it. */
  const [canvasShows, setCanvasShows] = useState('');
  const canvasPhotoReady = canvasPhotoLoad?.status === 'ready' && canvasShows === canvasView?.imageUrl;
  const photoAssignment = product.variantPhotos?.assignments.find(
    (item) => item.viewId === view?.id && item.groupKey === activePhoto?.key,
  );
  const hasGroupArea = !!(placement && photoAssignment?.placementRects?.[placement.id]);
  const groupAreaScope = !!activePhoto && (groupAreaEditing || hasGroupArea);
  const displayedRect =
    (groupAreaScope ? canvasView?.placements.find((item) => item.id === selectedId)?.rect : placement?.rect) ??
    placement?.rect;
  function writeEditorSelection(selection = editorSelectionRef.current) {
    if (photoGroups.length === 0 || !selection.viewId) return;
    try {
      window.sessionStorage.setItem(selectionStorageKey, serializePlacementVariantEditorSelection(selection));
    } catch {
      // Editor selection is best-effort session state. Product edits remain independent.
    }
  }
  function updateEditorSelection(change: Partial<PlacementVariantEditorSelection>) {
    const next = { ...editorSelectionRef.current, ...change };
    editorSelectionRef.current = next;
    writeEditorSelection(next);
    return next;
  }
  function setViewId(nextViewId: string) {
    if (selectedViewId.current !== nextViewId) {
      selectedViewId.current = nextViewId;
      invalidatePhotoPickerContext();
    }
    updateEditorSelection({ viewId: nextViewId });
    setViewIdState(nextViewId);
    dispatchWorkspace({
      type: 'selection-changed',
      viewId: nextViewId,
      placementId: editorSelectionRef.current.placementId,
    });
  }
  function setSelectedId(nextPlacementId: string | null) {
    updateEditorSelection({ placementId: nextPlacementId });
    setSelectedIdState(nextPlacementId);
    dispatchWorkspace({ type: 'selection-changed', viewId: selectedViewId.current, placementId: nextPlacementId });
  }
  function setActivePhotoGroup(nextAppearanceKey: string | null) {
    updateEditorSelection({ appearanceKey: nextAppearanceKey });
    setActivePhotoGroupState(nextAppearanceKey);
    dispatchWorkspace({ type: 'mode-canceled' });
  }
  function cancelDrawingTask() {
    if (workspaceMode.kind === 'movement-edit') dispatchWorkspace({ type: 'movement-drawing-canceled' });
    else dispatchWorkspace({ type: 'placement-drawing-canceled' });
  }
  function exitSizePreview() {
    if (workspaceMode.kind === 'size-preview') dispatchWorkspace({ type: 'mode-canceled' });
  }
  function closePhotoPicker() {
    const sessionId = photoPicker.sessionId;
    if (!sessionId) return;
    photoSessionGuard.current = { sessionId: '', pickerRevision: -1 };
    for (const claim of claimedPhotoSubmissions.current)
      if (claim.startsWith(`${sessionId}:`)) claimedPhotoSubmissions.current.delete(claim);
    dispatchPhotoPicker({ type: 'closed', sessionId });
  }
  function recordPickerUpload(sessionId: string, pickerRevision: number, image: PlacementProduct['images'][number]) {
    if (
      photoSessionGuard.current.sessionId !== sessionId ||
      photoSessionGuard.current.pickerRevision !== pickerRevision
    )
      return;
    setPickerImages((current) => (current.some((item) => item.id === image.id) ? current : [...current, image]));
  }
  function startPhotoPicker(
    intent: 'add-views' | 'replace-view' | 'assign-variant-groups',
    groupKeys: string[] = [],
    imageIds: string[] = [],
  ) {
    if ((intent !== 'add-views' && !view) || !prepareSelectionChange()) return false;
    cancelCalibration();
    const sessionId = uid();
    photoSessionGuard.current = { sessionId, pickerRevision: 0 };
    dispatchPhotoPicker({
      type: 'opened',
      sessionId,
      intent,
      productId: product.id,
      viewId: view?.id ?? '',
      targetRevision: interactionTargetRevision.current,
      ...(groupKeys.length ? { groupKeys } : {}),
      ...(imageIds.length ? { imageIds } : {}),
    });
    setPickerImages(product.images);
    return true;
  }
  useEffect(() => {
    if (activePhotoGroup && !photoGroups.some((group) => group.key === activePhotoGroup)) setActivePhotoGroup(null);
  }, [photoGroupSignature]);
  useEffect(() => {
    writeEditorSelection();
  }, [photoGroupSignature, selectionStorageKey]);
  useEffect(() => {
    if (!alignmentFocusRequested || !canvasPhotoReady) return;
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[data-confirm-variant-alignment]')?.focus({ preventScroll: true });
      setAlignmentFocusRequested(false);
    });
  }, [alignmentFocusRequested, canvasView?.imageUrl, canvasPhotoReady]);
  function choosePhotoGroup(key: string | null): boolean {
    if (!prepareSelectionChange()) return false;
    setAlignmentFocusRequested(false);
    setActivePhotoGroup(key);
    cancelCalibration();
    cancelDrawingTask();
    exitSizePreview();
    setInteractionRevision((value) => value + 1);
    return true;
  }
  function openVariantImagePicker(keys: string[]) {
    if (!keys.length || !startPhotoPicker('assign-variant-groups', keys)) return;
    const resolved = keys.length === 1 && view ? resolveVariantPhotoView(product, view.id, keys[0] ?? '') : null;
    if (resolved?.status === 'ready') {
      const imageId = product.images.find((image) => image.url === resolved.view.imageUrl)?.id ?? '';
      dispatchPhotoPicker({
        type: 'selection-changed',
        sessionId: photoSessionGuard.current.sessionId,
        pickerRevision: photoSessionGuard.current.pickerRevision,
        imageIds: imageId ? [imageId] : [],
      });
    }
  }
  function assignVariantImage(continueAdding = false) {
    if (photoPicker.intent !== 'assign-variant-groups' || !addingView || !view) return;
    const sessionId = photoPicker.sessionId;
    const pickerRevision = photoPicker.pickerRevision;
    const sessionKey = `${sessionId}:${pickerRevision}`;
    if (
      photoSessionGuard.current.sessionId !== sessionId ||
      photoSessionGuard.current.pickerRevision !== pickerRevision
    )
      return;
    const confirmation = confirmPlacementPhotoPicker(photoPicker, {
      sessionId,
      pickerRevision,
      productId: product.id,
      viewId: view.id,
      targetRevision: interactionTargetRevision.current,
    });
    if (confirmation.kind !== 'ready' || claimedPhotoSubmissions.current.has(sessionKey)) return;
    const imageId = confirmation.imageIds[0];
    const source = pickerImages.find((image) => image.id === imageId);
    if (!source) return;
    claimedPhotoSubmissions.current.add(sessionKey);
    const assignedKey = confirmation.groupKeys[0] ?? null;
    const applied = setProduct(
      (current) =>
        setVariantPhotoImage(
          { ...current, images: pickerImages },
          confirmation.targetViewId,
          confirmation.groupKeys,
          source.id,
        ),
      'photo-picker',
    );
    // An unchanged product (the colour already uses this image) still counts as assigned; a refused edit does not,
    // so the picker stays on this colour with its selection and the merchant can retry.
    if (!applied && editsRefused()) {
      claimedPhotoSubmissions.current.delete(sessionKey);
      dispatchPhotoPicker({ type: 'assignment-refused', sessionId, pickerRevision });
      return;
    }
    setActivePhotoGroup(assignedKey);
    exitSizePreview();
    cancelDrawingTask();
    if (continueAdding && nextPhotoTarget) {
      const nextRevision = photoPicker.pickerRevision + 1;
      photoSessionGuard.current = { sessionId, pickerRevision: nextRevision };
      dispatchPhotoPicker({
        type: 'assignment-advanced',
        sessionId,
        nextGroupKey: nextPhotoTarget.key,
        targetRevision: interactionTargetRevision.current,
      });
      setNotice(null);
      requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-photo-target]')?.focus());
      return;
    }
    closePhotoPicker();
    setNotice({ kind: 'message', reason: 'image-assigned' });
    requestAnimationFrame(() => {
      const row = Array.from(document.querySelectorAll<HTMLElement>('[data-photo-group-key]')).find(
        (item) => item.dataset.photoGroupKey === assignedKey,
      );
      (
        row?.querySelector<HTMLElement>('s-clickable') ??
        document.querySelector<HTMLElement>('[data-variant-photo-panel]')
      )?.focus({ preventScroll: true });
    });
  }
  function confirmViewImagePicker() {
    if (!addingView || photoPicker.intent === 'assign-variant-groups') return;
    const { sessionId, pickerRevision } = photoPicker;
    const claim = `${sessionId}:${pickerRevision}`;
    if (
      photoSessionGuard.current.sessionId !== sessionId ||
      photoSessionGuard.current.pickerRevision !== pickerRevision ||
      claimedPhotoSubmissions.current.has(claim)
    )
      return;
    const confirmation = confirmPlacementPhotoPicker(photoPicker, {
      sessionId,
      pickerRevision,
      productId: product.id,
      viewId: view?.id ?? '',
      targetRevision: interactionTargetRevision.current,
    });
    if (confirmation.kind !== 'ready') return;
    claimedPhotoSubmissions.current.add(claim);
    if (photoPicker.intent === 'replace-view') {
      const image = pickerImages.find((item) => item.id === confirmation.imageIds[0]);
      const targetView = product.views.find((item) => item.id === confirmation.targetViewId);
      if (!image || !targetView) return;
      setProduct(
        (current) => ({
          ...current,
          images: pickerImages,
          views: current.views.map((item) =>
            item.id === targetView.id
              ? {
                  ...item,
                  imageUrl: image.url,
                  imageWidth: image.width,
                  imageHeight: image.height,
                  needsAlignmentReview: item.placements.length > 0,
                }
              : item,
          ),
        }),
        'photo-picker',
      );
      setNotice({ kind: 'message', reason: 'image-changed' });
    } else {
      const additions = confirmation.imageIds.map((imageId) => ({ imageId, id: uid() }));
      const added = addViewsFromImages(
        { ...product, images: pickerImages },
        additions,
        translateUi('editor:placementWorkflowPreview.defaultNames.view'),
      );
      setProduct(added, 'photo-picker');
      const first = additions[0];
      if (first && !product.views.length && adapter.linkedPhotos) {
        // An undo step of its own: undo takes the variant photos back and keeps the photo just added.
        const linked = adapter.linkedPhotos;
        endUndoStep();
        setProduct((current) => withLinkedPhotos(current, first.id, linked), 'photo-picker');
      }
      if (first) setViewId(first.id);
      setExpandedViews((current) => [...current, ...additions.map((item) => item.id)]);
      setNotice(null);
      focusName();
    }
    setSelectedId(null);
    setPanel('settings');
    closePhotoPicker();
    exitSizePreview();
    cancelDrawingTask();
  }
  function changeArtworkRect(id: string, rect: PlacementRect, targetViewId = view?.id) {
    if (!targetViewId) return;
    setProduct((current) => artworkRectCandidate(current, targetViewId, id, rect));
  }
  function artworkRectCandidate(
    current: PlacementProduct,
    targetViewId: string,
    id: string,
    rect: PlacementRect,
  ): PlacementProduct {
    if (groupAreaScope && activePhoto) {
      try {
        return setVariantPhotoPlacementRect(current, targetViewId, activePhoto.key, id, clampPlacementRect(rect));
      } catch {
        setNotice({ kind: 'message', reason: 'areas-outside-image' });
        return current;
      }
    }
    return {
      ...current,
      views: current.views.map((item) =>
        item.id === targetViewId
          ? {
              ...item,
              placements: item.placements.map((area) =>
                area.id === id ? { ...area, rect: clampPlacementRect(rect) } : area,
              ),
            }
          : item,
      ),
    };
  }

  /** What a view's photo was measured at, while that photo is still the one shown and still there. */
  function measuredPhoto(item: EditorView) {
    const missing =
      photoLoads[item.imageUrl]?.status === 'failed' ||
      product.images.some((image) => image.url === item.imageUrl && removedPhotos?.has(image.id));
    return !missing && item.calibration && calibrationMatchesImage(item.calibration, item) ? item.calibration : null;
  }
  const calibration = canvasView ? measuredPhoto(canvasView) : null;
  function cancelCalibration() {
    if (workspaceMode.kind === 'measuring') dispatchWorkspace({ type: 'mode-canceled' });
  }
  const removal = removing ? locateOutlineItem(product, removing) : null;
  const copySourceData = copySource ? locateOutlineItem(product, copySource) : null;
  const dirty =
    !placementDraftEqual(draft.current, draft.saved) ||
    geometryInput !== null ||
    movementEditing ||
    !!adapter.unsettledSave?.();
  const publishedCurrent =
    !!publication?.published && !adapter.pending() && sameAsPublished(product, publication.published) && !geometryInput;
  const setupStatus = translateUi(
    publication?.published || adapter.hasPublished
      ? publishedCurrent
        ? adapter.kind === 'demo'
          ? 'editor:placementWorkflowPreview.status.previewPublished'
          : 'editor:placementWorkflowPreview.realPublished'
        : 'editor:placementWorkflowPreview.status.draftChanges'
      : 'editor:placementWorkflowPreview.status.draft',
  );
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  /** A pointer is down, so something may be dragged; the draft hears of it on release. */
  const pressed = useRef(false);
  useEffect(() => {
    const track = (event: Event) => {
      // A press also takes the focus from a field; only the window's own blur ends a drag without a release.
      if (event.type === 'blur' && event.target !== window) return;
      pressed.current = event.type === 'pointerdown';
    };
    const types = ['pointerdown', 'pointerup', 'pointercancel', 'blur'];
    for (const type of types) window.addEventListener(type, track, true);
    return () => {
      for (const type of types) window.removeEventListener(type, track, true);
    };
  }, []);
  const outlineSearch = outlineQuery.trim().toLocaleLowerCase(formatLocale);
  const returnTo = productsReturnPath(new URLSearchParams(location.search).get('returnTo'));
  const movementNeedsReview = !!(
    placement?.movementRect && !movementRectContainsPlacementRect(placement.movementRect, placement.rect)
  );
  const count = product.views.reduce((sum, item) => sum + item.placements.length, 0);
  const outlineItems = product.views.flatMap((item) => {
    const matchesView = item.name.toLocaleLowerCase(formatLocale).includes(outlineSearch);
    const areas = matchesView
      ? item.placements
      : item.placements.filter((area) => area.name.toLocaleLowerCase(formatLocale).includes(outlineSearch));
    return !outlineSearch || matchesView || areas.length ? [{ view: item, areas }] : [];
  });
  /** The one list of what blocks publishing, for the review and for the lines in the outline. */
  function publicationIssues(candidate: PlacementProduct): PlacementPublicationIssue[] {
    return [
      ...placementPublicationIssues(candidate, adapter.currency).map((issue) =>
        // Once another photo is chosen, the same key can ask for its alignment.
        adapter.goneUploads?.has(issue.key) && ['image-required', 'variant-image-required'].includes(issue.reason)
          ? { ...issue, reason: 'image-unavailable' as const }
          : issue,
      ),
      ...(adapter.publicationIssues?.(candidate) ?? []),
    ];
  }
  const placementCount = (value: number) =>
    translateUi('editor:placementWorkflowPreview.placementCount', {
      count: value,
      formattedCount: new Intl.NumberFormat(formatLocale).format(value),
    });
  const issues = publicationIssues(product);
  const problemsInOutline = outlineProblems(product, issues, {
    isOpen: (id) => !!outlineSearch || expandedViews.includes(id),
    liveViewIds: adapter.liveViewIds,
  });
  /** The words of a row's mark, each once, and whether something in it broke. */
  function outlineProblem(id: string | undefined) {
    const problems = id ? problemsInOutline.get(id) : undefined;
    return (
      problems && {
        broken: problems.some(({ broken }) => broken),
        texts: [...new Set(problems.map((problem) => outlineProblemText(problem, translateUi, formatLocale)))],
      }
    );
  }
  const problemIcon = (broken: boolean) => (
    <s-icon type="alert-circle" {...(broken ? { tone: 'critical' } : { color: 'subdued' })} />
  );
  /** One mark at the end of the row, whose place stays free without a problem. Pressing it does what the row does. */
  function outlineMark(id: string, open: () => void) {
    const problem = outlineProblem(id);
    if (!problem) return null;
    const wordsId = `placement-outline-problem-${encodeURIComponent(id)}`;
    return (
      <div class="placement-outline-mark" data-broken={problem.broken}>
        <s-clickable
          accessibilityLabel={problem.texts.join(', ')}
          interestFor={wordsId}
          borderRadius="base"
          onClick={(event) => {
            // The mark of a closed view goes when the view opens; the focus stays in the row.
            const row = event.currentTarget.closest('.placement-outline-mark')?.previousElementSibling;
            if (row instanceof HTMLElement) row.focus({ preventScroll: true });
            open();
          }}
        >
          <div class="placement-outline-mark-icon">{problemIcon(problem.broken)}</div>
        </s-clickable>
        <s-tooltip id={wordsId}>
          {problem.texts.map((text) => (
            <s-paragraph key={text}>{text}</s-paragraph>
          ))}
        </s-tooltip>
      </div>
    );
  }
  const selectedProblem = outlineProblem(placement?.id ?? view?.id);
  const nameFocusRevision = useRef(0);
  function focusName(editField = true) {
    const revision = ++nameFocusRevision.current;
    // Menu dismissal restores its trigger on a later frame. Move focus after that restoration.
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (revision !== nameFocusRevision.current) return;
          const field = main.current?.querySelector<HTMLElement>(
            editField ? '#placement-properties [data-editor-name-field]' : '.placement-object-name',
          );
          if (editField) field?.scrollIntoView({ block: 'nearest' });
          field?.focus({ preventScroll: !editField });
        }),
      ),
    );
  }
  function rename(nextView: EditorView, id: string | null) {
    if (select(nextView, id, true)) focusName();
  }
  function duplicatePlacementItem(item: PlacementOutlineItem) {
    const base = prepareSelectionChange();
    const source = base && locateOutlineItem(base, item);
    if (!base || !source?.placement) return;
    const id = uid();
    const next = duplicateProductPlacement(base, source.view.id, item.id, id);
    const updated = next.views.find((candidate) => candidate.id === source.view.id);
    if (!updated) return;
    setProduct(next);
    setOutlineQuery('');
    select(updated, id, true, false);
    exitSizePreview();
    setNotice({ kind: 'message', reason: 'placement-duplicated' });
    focusName();
  }
  function duplicateViewItem(item: Extract<OutlineItem, { kind: 'view' }>) {
    const base = prepareSelectionChange();
    if (!base || !locateOutlineItem(base, item)) return;
    const id = uid();
    const next = cloneProductView(base, item.id, id);
    const created = next.views.find((candidate) => candidate.id === id);
    if (!created) return;
    setProduct(next);
    setOutlineQuery('');
    select(created, null, true, false);
    setNotice({ kind: 'message', reason: 'view-duplicated' });
    focusName();
  }
  function renameOutlineItem(item: OutlineItem) {
    const base = prepareSelectionChange();
    const source = base && locateOutlineItem(base, item);
    if (!source) return;
    select(source.view, source.placement?.id ?? null, true, false);
    focusName();
  }
  function openCopy(item: PlacementOutlineItem) {
    const base = prepareSelectionChange();
    const source = base && locateOutlineItem(base, item);
    if (!base || !source?.placement) return;
    dispatchDialog({
      type: 'copy-placement-opened',
      id: uid(),
      source: { kind: 'placement', id: item.id, viewId: item.viewId },
      targetViewId: base.views.find((candidate) => candidate.id !== source.view.id)?.id ?? '',
    });
  }
  function requestRemove(item: OutlineItem, origin: 'outline' | 'inspector' | 'inspector-footer' = 'outline') {
    const base = prepareSelectionChange();
    if (!base || !locateOutlineItem(base, item)) return;
    dispatchDialog({ type: 'remove-requested', id: uid(), target: item, origin });
  }
  function collapseOtherViews() {
    const expanded = view ? [view.id] : [];
    setExpandedViews(expanded);
    outlineSort.cancelForViews(expandedViews.filter((id) => !expanded.includes(id)));
  }
  function toggleViewExpansion(item: EditorView) {
    const collapsing = expandedViews.includes(item.id);
    setExpandedViews((current) =>
      collapsing ? current.filter((id) => id !== item.id) : current.includes(item.id) ? current : [...current, item.id],
    );
    if (collapsing) outlineSort.cancelForViews([item.id]);
  }
  function moveOutlineItem(item: OutlineItem, direction: -1 | 1) {
    const base = prepareSelectionChange();
    const source = base && locateOutlineItem(base, item);
    if (!base || !source) return;
    const items = item.kind === 'view' ? base.views : source.view.placements;
    const index = items.findIndex((candidate) => candidate.id === item.id);
    const destination = index + direction;
    if (index < 0) return;
    if (destination < 0 || destination >= items.length) {
      setNotice({ kind: 'item-edge', itemKind: item.kind, edge: direction < 0 ? 'first' : 'last' });
      return;
    }
    if (item.kind === 'view') setProduct({ ...base, views: moveEditorItem(base.views, item.id, direction) });
    else
      setProduct({
        ...base,
        views: base.views.map((candidate) =>
          candidate.id === source.view.id
            ? { ...candidate, placements: moveEditorItem(source.view.placements, item.id, direction) }
            : candidate,
        ),
      });
    setNotice({ kind: 'item-moved', itemKind: item.kind, direction: direction < 0 ? 'up' : 'down' });
  }
  function focusOutlineControl(item: OutlineItem, action: 'remove' | 'select') {
    const role = item.kind === 'view' ? 'view' : 'placement';
    const attribute = `data-outline-${action}-${role}-id`;
    const candidates = main.current?.querySelectorAll<HTMLElement>(`[${attribute}]`);
    const target =
      candidates && Array.from(candidates).find((candidate) => candidate.getAttribute(attribute) === item.id);
    if (!target) {
      if (action === 'select' && !product.views.length)
        main.current?.querySelector<HTMLElement>('[data-outline-add-view]')?.focus({ preventScroll: true });
      return;
    }
    target.scrollIntoView({ block: 'nearest' });
    target.focus({ preventScroll: true });
  }
  function closeRemove() {
    const target = removing;
    if (dialog.kind === 'remove') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
    if (target)
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (removingOrigin !== 'outline')
            main.current
              ?.querySelector<HTMLElement>(
                removingOrigin === 'inspector-footer'
                  ? '.placement-remove-action s-button'
                  : '[data-inspector-actions]',
              )
              ?.focus({ preventScroll: true });
          else focusOutlineControl(target, 'remove');
        }),
      );
  }
  function confirmRemove() {
    if (!removing) return;
    const target = removing;
    const base = prepareSelectionChange();
    const source = base && locateOutlineItem(base, target);
    if (!base || !source) {
      if (dialog.kind === 'remove') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
      return;
    }
    let focusTarget: OutlineItem | null = null;
    let emptyAfterRemoval = false;
    if (target.kind === 'view') {
      const index = base.views.findIndex((candidate) => candidate.id === target.id);
      const views = base.views.filter((candidate) => candidate.id !== target.id);
      const neighbor = views[Math.min(index, views.length - 1)];
      emptyAfterRemoval = views.length === 0;
      setProduct({ ...base, views });
      setViewId(neighbor?.id ?? '');
      setSelectedId(null);
      setExpandedViews(neighbor ? [neighbor.id] : []);
      if (neighbor) focusTarget = { kind: 'view', id: neighbor.id };
    } else {
      const index = source.view.placements.findIndex((candidate) => candidate.id === target.id);
      const placements = source.view.placements.filter((candidate) => candidate.id !== target.id);
      const neighbor = placements[Math.min(index, placements.length - 1)];
      setProduct({
        ...base,
        views: base.views.map((candidate) =>
          candidate.id === source.view.id ? { ...candidate, placements } : candidate,
        ),
      });
      setViewId(source.view.id);
      setSelectedId(neighbor?.id ?? null);
      setExpandedViews((current) => (current.includes(source.view.id) ? current : [...current, source.view.id]));
      focusTarget = neighbor
        ? { kind: 'placement', id: neighbor.id, viewId: source.view.id }
        : { kind: 'view', id: source.view.id };
    }
    setPanel('placements');
    setGeometryInput(null);
    exitSizePreview();
    cancelDrawingTask();
    setOutlineQuery('');
    setNotice({ kind: 'item-removed', itemKind: target.kind });
    if (dialog.kind === 'remove') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
    if (focusTarget)
      requestAnimationFrame(() => requestAnimationFrame(() => focusOutlineControl(focusTarget, 'select')));
    else if (emptyAfterRemoval)
      requestAnimationFrame(() =>
        requestAnimationFrame(() => main.current?.querySelector<HTMLElement>('[data-outline-add-view]')?.focus()),
      );
  }
  function reorderOutline(source: OutlineItem, target: OutlineItem, edge: 'before' | 'after') {
    const base = prepareSelectionChange();
    const located = base && locateOutlineItem(base, source);
    if (!base || !located || !locateOutlineItem(base, target)) return;
    if (source.kind === 'view' && target.kind === 'view') {
      const views = moveEditorItemTo(base.views, source.id, target.id, edge);
      if (views === base.views) return;
      setProduct({ ...base, views });
    } else if (source.kind === 'placement' && target.kind === 'placement' && source.viewId === target.viewId) {
      const view = base.views.find((item) => item.id === source.viewId);
      if (!view) return;
      const placements = moveEditorItemTo(view.placements, source.id, target.id, edge);
      if (placements === view.placements) return;
      setProduct({
        ...base,
        views: base.views.map((item) => (item.id === source.viewId ? { ...item, placements } : item)),
      });
    } else return;
    setNotice({ kind: 'message', reason: 'order-updated' });
  }
  function itemMenuItems(item: OutlineItem, origin: 'outline' | 'inspector' = 'outline') {
    const source = locateOutlineItem(product, item);
    const siblings = item.kind === 'view' ? product.views : (source?.view.placements ?? []);
    const index = siblings.findIndex((candidate) => candidate.id === item.id);
    return (
      <>
        <s-button onClick={() => renameOutlineItem(item)}>
          {translateUi('editor:placementWorkflowPreview.rename')}
        </s-button>
        {item.kind === 'view' ? (
          <s-button onClick={() => duplicateViewItem(item)}>
            {translateUi('editor:placementWorkflowPreview.duplicateView')}
          </s-button>
        ) : (
          <>
            <s-button onClick={() => duplicatePlacementItem(item)}>
              {translateUi('editor:placementWorkflowPreview.duplicatePlacement')}
            </s-button>
            <s-button disabled={product.views.length < 2} onClick={() => openCopy(item)}>
              {translateUi('editor:placementWorkflowPreview.copyToAnotherView')}
            </s-button>
          </>
        )}
        <s-button disabled={index <= 0} onClick={() => moveOutlineItem(item, -1)}>
          {translateUi('editor:placementWorkflowPreview.moveUp')}
        </s-button>
        <s-button disabled={index < 0 || index >= siblings.length - 1} onClick={() => moveOutlineItem(item, 1)}>
          {translateUi('editor:placementWorkflowPreview.moveDown')}
        </s-button>
        <s-button tone="critical" onClick={() => requestRemove(item, origin)}>
          {translateUi(
            item.kind === 'view'
              ? 'editor:placementWorkflowPreview.removeView'
              : 'editor:placementWorkflowPreview.removePlacement',
          )}
        </s-button>
      </>
    );
  }
  function outlineActions(item: OutlineItem, label: string) {
    const menuId = `placement-outline-actions-${item.kind}-${encodeURIComponent(item.id)}`;
    return (
      <div class="placement-outline-actions">
        <button
          type="button"
          data-placement-row-action="remove"
          data-outline-remove-view-id={item.kind === 'view' ? item.id : undefined}
          data-outline-remove-placement-id={item.kind === 'placement' ? item.id : undefined}
          aria-label={translateUi('editor:placementWorkflowPreview.removeNamedItem', { itemName: label })}
          onClick={() => requestRemove(item)}
        >
          <span class="placement-row-action-icon placement-row-remove" aria-hidden="true">
            <s-icon type="delete" />
          </span>
        </button>
        <button
          type="button"
          data-placement-row-action="more"
          data-placement-row-more
          aria-label={translateUi('editor:placementWorkflowPreview.moreActionsFor', { itemName: label })}
          aria-haspopup="menu"
          aria-controls={menuId}
          commandfor={menuId}
          command="--show"
        >
          <span class="placement-row-action-icon placement-row-more-icon" aria-hidden="true">
            <s-icon type="menu-horizontal" />
          </span>
        </button>
        <s-menu
          id={menuId}
          accessibilityLabel={translateUi('editor:placementWorkflowPreview.actionsForItem', { itemName: label })}
        >
          {itemMenuItems(item)}
        </s-menu>
      </div>
    );
  }
  function dragHandle(item: OutlineItem, label: string) {
    return (
      <button
        type="button"
        class="placement-drag-handle"
        disabled={!!outlineSearch}
        aria-label={translateUi('editor:placementWorkflowPreview.reorderNamedItem', { itemName: label })}
        title={translateUi('editor:placementWorkflowPreview.dragToReorderUseArrowKeysToMoveUpOrDown')}
        onPointerDown={(event) => outlineSort.start(event, item)}
        onPointerMove={outlineSort.move}
        onPointerUp={outlineSort.end}
        onPointerCancel={() => outlineSort.finish(false)}
        onLostPointerCapture={() => outlineSort.finish(false)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          const direction = event.key === 'ArrowUp' ? -1 : 1;
          const items =
            item.kind === 'view'
              ? product.views
              : (product.views.find((view) => view.id === item.viewId)?.placements ?? []);
          const index = items.findIndex((candidate) => candidate.id === item.id);
          if (index < 0 || index + direction < 0 || index + direction >= items.length) {
            setNotice({ kind: 'item-edge', itemKind: item.kind, edge: direction === -1 ? 'first' : 'last' });
            return;
          }
          if (item.kind === 'view')
            setProduct((current) => ({ ...current, views: moveEditorItem(current.views, item.id, direction) }));
          else
            setProduct((current) => ({
              ...current,
              views: current.views.map((view) =>
                view.id === item.viewId
                  ? { ...view, placements: moveEditorItem(view.placements, item.id, direction) }
                  : view,
              ),
            }));
          setNotice({ kind: 'item-moved', itemKind: item.kind, direction: direction === -1 ? 'up' : 'down' });
        }}
      >
        <s-icon type="drag-handle" size="small" />
      </button>
    );
  }
  function openViewDialog(replace = false) {
    const imageId = replace ? product.images.find((image) => image.url === view?.imageUrl)?.id : undefined;
    if (!startPhotoPicker(replace ? 'replace-view' : 'add-views', [], imageId ? [imageId] : [])) return;
  }

  useEffect(() => {
    const wide = matchMedia('(min-width: 1181px)');
    const phone = matchMedia('(max-width: 800px)');
    const update = () => {
      setWideEditor(wide.matches);
      setPhoneEditor(phone.matches);
    };
    wide.addEventListener('change', update);
    phone.addEventListener('change', update);
    return () => {
      wide.removeEventListener('change', update);
      phone.removeEventListener('change', update);
    };
  }, []);

  const outlineSort = useOutlineSort({ disabled: !!outlineSearch, onReorder: reorderOutline });

  useEffect(() => {
    document.documentElement.dataset.adminContentReady = 'true';
    document.dispatchEvent(new Event('insignia:admin-ready'));
    const unload = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current && !adapter.leaving?.()) event.preventDefault();
    };
    const navigate = (event: MouseEvent) => {
      if (
        !dirtyRef.current ||
        event.defaultPrevented ||
        event.button ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event
        .composedPath()
        .find(
          (node): node is Element => node instanceof Element && node.matches('a[href],s-link[href],s-button[href]'),
        );
      if (!link || link.getAttribute('target') === '_blank' || link.hasAttribute('download')) return;
      const target = new URL(link.getAttribute('href') ?? '', location.href);
      if (target.origin !== location.origin || target.pathname === location.pathname) return;
      event.preventDefault();
      dispatchDialog({ type: 'leave-requested', id: uid(), href: target.href });
    };
    window.addEventListener('beforeunload', unload);
    document.addEventListener('click', navigate, true);
    return () => {
      window.removeEventListener('beforeunload', unload);
      document.removeEventListener('click', navigate, true);
    };
  }, []);

  function patchView(change: Partial<EditorView>) {
    setProduct((current) => ({
      ...current,
      views: current.views.map((item) => (item.id === view?.id ? { ...item, ...change } : item)),
    }));
    setErrors({});
    setNotice(null);
  }
  function patchPlacement(change: Partial<EditorPlacement>) {
    if (!placement || !view) return;
    if (change.rect && groupAreaScope) {
      changeArtworkRect(placement.id, change.rect);
      return;
    }
    patchView({
      placements: view.placements.map((item) => (item.id === placement.id ? { ...item, ...change } : item)),
    });
  }
  function cancelMovementAreaEdit() {
    if (workspaceMode.kind === 'movement-edit') dispatchWorkspace({ type: 'mode-canceled' });
    setNotice((current) =>
      current?.kind === 'message' && current.reason.startsWith('movement-edit-before-') ? null : current,
    );
  }
  function startMovementAreaEdit() {
    if (activePhoto) {
      setNotice({ kind: 'message', reason: 'shared-image-required' });
      return;
    }
    if (!placement || !view?.imageUrl) return;
    const candidate = prepareSelectionChange();
    const selectedView = candidate?.views.find((item) => item.id === view.id);
    const selectedPlacement = selectedView?.placements.find((item) => item.id === placement.id);
    if (!candidate || !selectedPlacement) return;
    cancelCalibration();
    exitSizePreview();
    dispatchWorkspace({
      type: 'movement-edit-started',
      viewId: view.id,
      placementId: placement.id,
      draft: selectedPlacement.movementRect ? { ...selectedPlacement.movementRect } : null,
    });
    if (matchMedia('(max-width: 800px)').matches) {
      setExpandedCanvas(true);
      window.scrollTo({ top: 0 });
    }
  }
  function redrawMovementArea() {
    if (!movementEditing) return;
    dispatchWorkspace({ type: 'movement-redraw-started' });
    exitSizePreview();
    if (matchMedia('(max-width: 800px)').matches) {
      setExpandedCanvas(true);
      window.scrollTo({ top: 0 });
    }
  }
  function completeMovementAreaEdit() {
    if (!placement || !movementDraft || drawing) return;
    if (!movementRectContainsPlacementRect(movementDraft, placement.rect)) {
      dispatchWorkspace({
        type: 'movement-error',
        viewId: view?.id ?? '',
        placementId: placement.id,
        reason: 'movement-must-contain-artwork',
      });
      return;
    }
    endUndoStep();
    patchPlacement({ movementRect: { ...movementDraft } });
    endUndoStep();
    if (view) dispatchWorkspace({ type: 'movement-edit-committed', viewId: view.id, placementId: placement.id });
    setNotice((current) =>
      current?.kind === 'message' && current.reason.startsWith('movement-edit-before-') ? null : current,
    );
  }
  function openSetupCopy() {
    if (adapter.setupCopyAllowed === false || copyingSetup) return;
    const candidate = prepareSelectionChange();
    if (!candidate) return;
    const blocking = draftSaveProblems(candidate, adapter.currency);
    if (Object.keys(blocking).length) {
      setErrors(blocking);
      setNotice({ kind: 'message', reason: 'copy-validation-failed' });
      return;
    }
    cancelCalibration();
    cancelDrawingTask();
    dispatchDialog({
      type: 'copy-setup-opened',
      id: uid(),
      source: structuredClone(canonicalPlacementDecimals(candidate, adapter.currency)),
      links: canonicalBindingPrices(adapter.getBindings?.() ?? {}, adapter.currency),
    });
  }
  /**
   * Start measuring an explicit view. A caller that selects a view in the same event cannot rely on
   * `view`, which is still the previous render's value, so it passes the target and its placement.
   */
  function startMeasurementFor(target: EditorView | undefined, placementId: string | null): boolean {
    if (!target?.imageUrl || !prepareSelectionChange()) return false;
    const current =
      target.calibration && calibrationMatchesImage(target.calibration, target) ? target.calibration : null;
    dispatchWorkspace({
      type: 'measurement-started',
      viewId: target.id,
      placementId,
      imageUrl: target.imageUrl,
      line: current ? { a: current.a, b: current.b } : null,
      distance: current ? String(current.distanceCm) : '',
    });
    if (matchMedia('(max-width: 800px)').matches) {
      setExpandedCanvas(true);
    }
    return true;
  }
  function startMeasurement() {
    startMeasurementFor(view, selectedId);
  }
  function applyMeasurement() {
    if (!view || workspaceMode.kind !== 'measuring') return;
    if (workspaceMode.viewId !== view.id || workspaceMode.imageUrl !== view.imageUrl) {
      // The line was drawn on another view or image: never apply it here and never fail silently.
      // Restart measuring on the visible image with the existing message, or leave measuring cleanly.
      if (startMeasurementFor(view, selectedId))
        dispatchWorkspace({ type: 'measurement-error', reason: 'points-invalid' });
      else cancelCalibration();
      return;
    }
    const parsed = placementCalibrationSchema.safeParse({
      imageUrl: view.imageUrl,
      imageWidth: view.imageWidth,
      imageHeight: view.imageHeight,
      ...workspaceMode.line,
      distanceCm: decimalOrNaN(workspaceMode.distance),
    });
    if (
      !parsed.success ||
      Object.values(workspaceMode.pointInputs).some(
        (value) => typeof value !== 'string' || parseDecimalNumber(value) === null,
      )
    ) {
      dispatchWorkspace({
        type: 'measurement-error',
        reason: measurementErrorReason(decimalOrNaN(workspaceMode.distance)),
      });
      return;
    }
    endUndoStep();
    patchView({ calibration: parsed.data });
    endUndoStep();
    dispatchWorkspace({ type: 'measurement-committed', viewId: view.id, imageUrl: view.imageUrl });
  }
  function clearMeasurement() {
    endUndoStep();
    patchView({ calibration: undefined });
    endUndoStep();
    cancelCalibration();
  }
  function openMethodEditor(methodId?: string) {
    if (!placement || !prepareSelectionChange()) return;
    endUndoStep();
    setExpandedMethodIds([]);
    dispatchDialog({
      type: 'method-manager-opened',
      id: uid(),
      productId: product.id,
      target: { viewId: view?.id ?? '', placementId: placement.id },
      targetRevision: interactionTargetRevision.current,
      ...(methodId ? { initialMethodId: methodId } : {}),
      draft: structuredClone({ methodIds: placement.methodIds, sizes: placement.sizes }),
    });
  }
  function positionField({ viewId, placementId, key }: NonNullable<typeof geometryInput>) {
    return JSON.stringify([viewId, placementId, groupAreaScope ? activePhoto?.key : null, key]);
  }
  function positionFraction(input: NonNullable<typeof geometryInput>) {
    return percentFraction(shownPositions.current, positionField(input), input.value);
  }
  /** The product with the typed, not yet committed area value, on the area being edited (shared or per appearance). */
  function geometryInputCandidate(input: NonNullable<typeof geometryInput>, typed: number): PlacementProduct | null {
    const area = product.views
      .find((item) => item.id === input.viewId)
      ?.placements.find((item) => item.id === input.placementId);
    if (!area) return null;
    const rect = groupAreaScope && displayedRect ? displayedRect : area.rect;
    const candidate = artworkRectCandidate(product, input.viewId, input.placementId, { ...rect, [input.key]: typed });
    return recheckChangedAreas(product, candidate);
  }
  function prepareSelectionChange(): PlacementProduct | null {
    if (movementEditing) {
      setNotice({ kind: 'message', reason: 'movement-edit-before-selection' });
      return null;
    }
    if (!geometryInput) return product;
    const typedGeometry = positionFraction(geometryInput);
    if (typedGeometry === null) {
      setErrors({
        [`views.${geometryInput.viewId}.placements.${geometryInput.placementId}.rect.${geometryInput.key}`]:
          'geometry-input-required',
      });
      setNotice({ kind: 'message', reason: 'geometry-input-before-selection' });
      setViewId(geometryInput.viewId);
      setSelectedId(geometryInput.placementId);
      setPanel('settings');
      requestAnimationFrame(() =>
        main.current?.querySelector<HTMLElement>(`s-text-field[name="area-${geometryInput.key}"]`)?.focus(),
      );
      return null;
    }
    const candidate = geometryInputCandidate(geometryInput, typedGeometry);
    if (!candidate) return null;
    setProduct(candidate);
    setGeometryInput(null);
    return candidate;
  }
  function select(nextView: EditorView, id: string | null, openSettings = false, commitPending = true) {
    if (movementEditing) {
      setNotice({ kind: 'message', reason: 'movement-edit-before-selection' });
      return false;
    }
    if (commitPending && !prepareSelectionChange()) return false;
    cancelCalibration();
    const origin = document.activeElement;
    const hiddenOutlineOrigin =
      openSettings && !wideEditor && origin instanceof HTMLElement && !!origin.closest('#placement-outline');
    const keyboardSelection = origin?.matches(':focus-visible') ?? false;
    setExpandedViews((current) => (current.includes(nextView.id) ? current : [...current, nextView.id]));
    setViewId(nextView.id);
    setSelectedId(id);
    if (id === null) exitSizePreview();
    cancelDrawingTask();
    if (openSettings) {
      setPanel('settings');
    }
    requestAnimationFrame(() => {
      document.querySelector('.placement-properties-body')?.scrollTo({ top: 0 });
      if (matchMedia('(max-width: 800px)').matches) window.scrollTo({ top: 0 });
    });
    // The compact outline disappears after selection. Keep focus in the visible panel,
    // without opening the phone keyboard after a pointer selection.
    if (hiddenOutlineOrigin) focusName(keyboardSelection);
    return true;
  }
  function add(targetView?: EditorView) {
    const base = prepareSelectionChange();
    const currentView = base?.views.find((item) => item.id === (targetView ?? view)?.id);
    if (!base || !currentView) return;
    const id = uid();
    const updated = addPlacement(
      currentView,
      nextItemName(
        translateUi('editor:placementWorkflowPreview.defaultNames.placement'),
        currentView.placements.map((area) => area.name),
      ),
      id,
      translateUi('editor:placementWorkflowPreview.defaultNames.standardSize'),
    );
    setProduct(withView(base, updated));
    setExpandedViews((current) => (current.includes(currentView.id) ? current : [...current, currentView.id]));
    setViewId(currentView.id);
    setErrors({});
    setNotice(null);
    setSelectedId(id);
    setPanel('settings');
    exitSizePreview();
    cancelDrawingTask();
    requestAnimationFrame(() => {
      document.querySelector('.placement-properties-body')?.scrollTo({ top: 0 });
    });
    focusName();
  }
  function geometry(input: NonNullable<typeof geometryInput>) {
    if (movementEditing) return;
    const fraction = positionFraction(input);
    if (fraction === null) return;
    if (displayedRect && displayedRect[input.key] !== fraction)
      changeArtworkRect(input.placementId, { ...displayedRect, [input.key]: fraction }, input.viewId);
    setGeometryInput((current) => (current && positionField(current) === positionField(input) ? null : current));
  }
  async function saveDraft(fromPublishDialog = false): Promise<boolean> {
    if (writeBusyRef.current || locked() || adapter.readOnly) return false;
    if (movementEditing) {
      setNotice({ kind: 'message', reason: 'movement-edit-before-save' });
      return false;
    }
    if (
      addingView ||
      (dialog.kind !== 'closed' && !(fromPublishDialog && dialog.kind === 'publish')) ||
      calibrationEditing
    )
      return false;
    let candidate = product;
    if (geometryInput) {
      const { key, viewId: targetView, placementId } = geometryInput;
      const typedValue = positionFraction(geometryInput);
      if (typedValue === null) {
        setErrors({ [`views.${targetView}.placements.${placementId}.rect.${key}`]: 'geometry-input-required' });
        setNotice({ kind: 'message', reason: 'invalid-setup' });
        return false;
      }
      candidate = geometryInputCandidate(geometryInput, typedValue) ?? product;
      // The value was refused for this appearance and the notice says why: don't save without it.
      if (candidate === product) return false;
    }
    const blocking = draftSaveProblems(candidate, adapter.currency);
    if (Object.keys(blocking).length) {
      setErrors(blocking);
      setNotice({ kind: 'message', reason: 'invalid-setup' });
      const firstView = candidate.views.find((item) =>
        Object.keys(blocking).some((key) => key.startsWith(`views.${item.id}.`)),
      );
      setOutlineQuery('');
      if (firstView) {
        const firstArea = firstView.placements.find((area) =>
          Object.keys(blocking).some((key) => key.startsWith(`views.${firstView.id}.placements.${area.id}.`)),
        );
        select(firstView, firstArea?.id ?? null, true, false);
      }
      requestAnimationFrame(() => {
        goToControl(document.querySelector<HTMLElement>('[data-field-invalid="true"]'));
      });
      return false;
    }
    const transportIssues = adapter.saveIssues?.(candidate) ?? [];
    if (transportIssues.length) {
      setNotice({ kind: 'publication-issue', issue: transportIssues[0]! });
      return false;
    }
    setErrors({});
    candidate = canonicalPlacementDecimals(candidate, adapter.currency);
    writeBusyRef.current = true;
    setWriteBusy(true);
    try {
      const confirmed = await adapter.save(candidate, settledEarlier);
      if (confirmed) candidate = confirmed;
    } catch (error) {
      // In production the host's banner explains every failed save (unconfirmed, conflict or rejection); one message.
      setNotice(configRejectionFrom(error) || production ? null : { kind: 'message', reason: 'storage-save-failed' });
      return false;
    } finally {
      writeBusyRef.current = false;
      setWriteBusy(false);
    }
    settleWritten(candidate);
    setGeometryInput(null);
    cancelDrawingTask();
    setNotice({ kind: 'message', reason: 'draft-saved' });
    return true;
  }
  function save() {
    saveDraft();
  }
  /** Only a product with a stored setup can be chosen for the plan, so a new one is saved first. */
  async function chooseForPlan() {
    if (adapter.revision() > 0 || (await saveDraft(true))) adapter.planFull?.choose?.();
  }
  function openPublishReview() {
    if (!product.views.length || adapter.readOnly || adapter.publicationBlocked || writeBusyRef.current || locked())
      return;
    if (movementEditing) {
      setNotice({ kind: 'message', reason: 'movement-edit-before-publish' });
      return;
    }
    if (calibrationEditing || methodDraft || copyingSetup || imageProcessing) return;
    const candidate = prepareSelectionChange();
    if (!candidate) return;
    endUndoStep();
    dispatchDialog({
      type: 'publish-opened',
      id: uid(),
      product: structuredClone(canonicalPlacementDecimals(candidate, adapter.currency)),
      revision: adapter.revision(),
      issues: [...publicationIssues(candidate), ...imageLoadIssues(candidate)],
    });
    adapter.planFull?.recheck();
    if (adapter.checkPublicationWait) {
      setCheckingWait(true);
      void adapter.checkPublicationWait().finally(() => setCheckingWait(false));
    }
  }
  async function confirmPublish() {
    if (adapter.readOnly || adapter.publicationBlocked || writeBusyRef.current || locked()) return;
    if (adapter.publicationWait || adapter.planFull || checkingWait) return;
    if (!publishReview || dialog.kind !== 'publish' || dialog.id !== publishReview.id) return;
    const imageIssues = imageLoadIssues(publishReview.product);
    if (imageIssues.length) {
      dispatchDialog({ type: 'publish-issues-updated', id: publishReview.id, issues: imageIssues });
      return;
    }
    // An earlier try's error goes away.
    dispatchDialog({ type: 'publish-issues-updated', id: publishReview.id, issues: [] });
    writeBusyRef.current = true;
    setWriteBusy(true);
    let result: ProductPublicationResult;
    let shopifyBusy = false;
    let refused = false;
    try {
      result = await adapter.publish(publishReview.product, publishReview.revision, settledEarlier);
    } catch (error) {
      const rejection = configRejectionFrom(error);
      if (rejection) {
        if (adapter.pending() && rejection.code !== 'PUBLICATION_ANCHOR_CONFLICT')
          result = { status: 'pending' }; // The write may have committed: keep the pending flow.
        else {
          // Refused, not lost: close the review so the merchant can fix the edit the host's banner names.
          dispatchDialog({ type: 'dialog-closed', id: publishReview.id });
          setNotice(null);
          refused = true;
          result = { status: 'rejected' };
        }
      } else {
        shopifyBusy = isShopifyBusy(error);
        result = { status: 'storage-error', reason: 'write-failed' };
      }
    } finally {
      writeBusyRef.current = false;
      setWriteBusy(false);
    }
    // A refused publish can follow a committed draft save. The draft that save stored (only this write's, never an
    // observation that merely arrived meanwhile) becomes the editor's draft, as a successful save's would.
    const confirmed =
      (refused || shopifyBusy || result.status === 'rejected') && !adapter.pending()
        ? (adapter.savedByRefusedPublish?.() ?? null)
        : null;
    if (refused) {
      if (confirmed) adoptSettled(confirmed);
      return;
    }
    if (shopifyBusy && confirmed) adoptSettled(confirmed);
    if (result.status === 'changed') {
      adoptSettled(result.product);
      dispatchDialog({ type: 'dialog-closed', id: publishReview.id });
      setNotice({ kind: 'message', reason: 'draft-changed' });
      return;
    }
    if (result.status === 'rejected' || result.status === 'retry-required') {
      if (confirmed) adoptSettled(confirmed);
      // With retained custody, the host renders the Retry action for the original request.
      dispatchDialog({ type: 'dialog-closed', id: publishReview.id });
      setNotice(result.status === 'rejected' ? { kind: 'message', reason: 'publish-failed' } : null);
      return;
    }
    if (result.status === 'pending') {
      dispatchDialog({ type: 'publish-failed', id: publishReview.id, reason: 'pending' });
      return;
    }
    if (result.status === 'invalid') {
      dispatchDialog({ type: 'publish-issues-updated', id: publishReview.id, issues: result.issues });
      return;
    }
    if (result.status !== 'published') {
      dispatchDialog({
        type: 'publish-failed',
        id: publishReview.id,
        reason: result.status === 'conflict' ? 'conflict' : shopifyBusy ? 'busy' : 'storage-error',
      });
      return;
    }
    settleWritten(result.state.draft);
    setPublication(result.state);
    setErrors({});
    dispatchDialog({ type: 'dialog-closed', id: publishReview.id });
    setNotice(publishSucceeded);
  }
  /** Measures the view's own image, which the measurement is stored for, also while an appearance photo is shown. */
  function measureViewImage() {
    // Showing the view's own image ends a movement area edit, so first check that none is open.
    if (!prepareSelectionChange()) return;
    setActivePhotoGroup(null);
    startMeasurement();
  }
  /** What measuring gave for this image, or the offer to measure it. */
  function measurement(target: EditorView, area?: EditorPlacement) {
    if (calibration) return <PlacementImageScale view={target} calibration={calibration} placement={area} />;
    const measured = target.calibration && calibrationMatchesImage(target.calibration, target);
    if (!production || !target.imageUrl || calibrationEditing || measured) return null;
    return <PlacementMeasurementOffer outdated={!!target.calibration} onMeasure={measureViewImage} />;
  }
  function reviewAppearanceAlignment(key: string) {
    if (!choosePhotoGroup(key)) return;
    if (matchMedia('(max-width: 800px)').matches) {
      setExpandedCanvas(true);
      window.scrollTo({ top: 0 });
    }
    setAlignmentFocusRequested(true);
  }
  /** Opens a problem's step once its view and placement are the selected ones, so it uses that render's values. */
  const openIssueStep = useRef<(issue: PlacementPublicationIssue) => void>(() => {});
  openIssueStep.current = (issue) => {
    const step = publishIssueStep(issue);
    if (step === 'choose-image') openViewDialog(true);
    else if (step === 'choose-variant-image' && issue.groupKey) openVariantImagePicker([issue.groupKey]);
    else if (step === 'check-variant-alignment' && issue.groupKey) reviewAppearanceAlignment(issue.groupKey);
    else if (step === 'add-placement') add();
    else if (step === 'choose-methods') openMethodEditor();
    else if (step === 'set-movement-area') startMovementAreaEdit();
  };
  function reviewPublishIssue(issue: PlacementPublicationIssue) {
    if (!prepareSelectionChange()) return;
    if (dialog.kind === 'publish') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
    const step = publishIssueStep(issue);
    // An appearance's photo is shown for its own problems only: the other steps are about the view's own image.
    if (issue.groupKey || step !== 'field') setActivePhotoGroup(issue.groupKey ?? null);
    const target = product.views.find((item) => item.id === issue.viewId) ?? product.views[0];
    if (target) select(target, issue.placementId ?? null, true, false);
    if (step === 'review-methods') {
      const methods = main.current?.querySelector<HTMLElement>('.placement-method-review');
      requestAnimationFrame(() => goToControl(methods?.querySelector<HTMLElement>('s-button')));
      return;
    }
    if (step !== 'field' && step !== 'variant-images') {
      // Two frames: the closing dialog gives focus back in the first.
      requestAnimationFrame(() => requestAnimationFrame(() => openIssueStep.current(issue)));
      return;
    }
    if (issue.groupKey)
      requestAnimationFrame(() => {
        const panel = document.querySelector<HTMLElement>('[data-variant-photo-panel]');
        scrollInPage(panel, 'start');
        panel?.focus({ preventScroll: true });
      });
    setErrors({ [issue.key]: issue.reason });
    setNotice({ kind: 'publication-issue', issue });
    requestAnimationFrame(() => {
      const field = main.current?.querySelector<HTMLElement>('[data-field-invalid="true"]');
      goToControl(field);
      if (!field && issue.key.endsWith('.prices')) {
        const methods = main.current?.querySelector<HTMLElement>('[data-placement-methods]');
        // A selector list matches in document order, where the section's Manage button precedes every price.
        goToControl(
          methods?.querySelector<HTMLElement>('.placement-price-row s-text-field') ??
            methods?.querySelector<HTMLElement>('s-button'),
        );
      }
    });
  }
  async function discard() {
    if (writeBusyRef.current || locked()) return;
    if (adapter.unsettledSave?.()) {
      writeBusyRef.current = true;
      setWriteBusy(true);
      try {
        const stored = await adapter.abandonSave?.();
        if (stored) adoptSettled(stored);
      } catch {
        // The edits stay, and the host's banner says that the save is still unsettled.
        if (dialog.kind === 'discard') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
        return;
      } finally {
        writeBusyRef.current = false;
        setWriteBusy(false);
      }
    }
    cancelCalibration();
    cancelMovementAreaEdit();
    changeDraft({ type: 'discarded' });
    const restored = latestDraft().current;
    adapter.restoreBindings?.(restored.bindings);
    invalidatePhotoPickerContext();
    shownPositions.current.clear();
    endUndoStep();
    dispatchWorkspace({ type: 'mode-canceled' });
    setGeometryInput(null);
    setErrors({});
    if (dialog.kind === 'discard') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
    const restoredView = restored.product.views.find((item) => item.id === viewId) ?? restored.product.views[0];
    setViewId(restoredView?.id ?? '');
    setSelectedId(
      restoredView?.placements.some((area) => area.id === selectedId)
        ? selectedId
        : (restoredView?.placements[0]?.id ?? null),
    );
    setNotice({ kind: 'message', reason: 'changes-discarded' });
  }
  const fieldError = (path: string) => {
    const reason = errors[`views.${view?.id}.placements.${placement?.id}.${path}`] as PlacementIssueReason | undefined;
    return reason ? placementIssueProblem(reason, translateUi) : undefined;
  };
  const errorText = (key: string) => {
    const reason = errors[key] as PlacementIssueReason | undefined;
    return reason ? placementIssueProblem(reason, translateUi) : undefined;
  };
  const previewSize = placement?.sizes.find((size) => size.id === previewSizeId) ?? placement?.sizes[0];
  /** Selects this view and placement of a product that replaces the shown one, or the first when they are gone. */
  function selectIn(next: PlacementProduct, wantedView: string, wantedPlacement: string | null) {
    const nextView = next.views.find((item) => item.id === wantedView) ?? next.views[0];
    setViewId(nextView?.id ?? '');
    setSelectedId(
      wantedPlacement === null || nextView?.placements.some((item) => item.id === wantedPlacement)
        ? wantedPlacement
        : (nextView?.placements[0]?.id ?? null),
    );
    if (nextView) setExpandedViews((current) => (current.includes(nextView.id) ? current : [...current, nextView.id]));
  }
  if (adapter.editor)
    adapter.editor.current = {
      notReplaceable: () => {
        if (writeBusyRef.current || pressed.current) return 'later';
        const { current, saved } = latestDraft();
        return dirty ||
          !placementDraftEqual(current, saved) ||
          addingView ||
          removingSetup ||
          dialog.kind !== 'closed' ||
          !['idle', 'size-preview'].includes(workspaceMode.kind) ||
          main.current?.querySelector('[data-unapplied-choice]')
          ? 'unsaved'
          : null;
      },
      replace: (next) => {
        replacedWith.current = next;
        endUndoStep();
        // As after a reload: Undo must not bring back the version that the other tab replaced.
        changeDraft({ type: 'saved', saved: snapshot(next) });
        changeDraft({ type: 'discarded' });
        invalidatePhotoPickerContext();
        shownPositions.current.clear();
        setErrors({});
        setNotice(null);
        const shown = next.views.find((item) => item.id === viewId);
        if (!shown || (selectedId !== null && !shown.placements.some((item) => item.id === selectedId)))
          selectIn(next, viewId, selectedId);
      },
    };
  function restoreHistory(direction: 'undo' | 'redo') {
    if (adapter.readOnly || movementEditing || calibrationEditing || writeBusyRef.current || locked()) return;
    endUndoStep();
    if (geometryInput) {
      if (direction === 'redo') return;
      setGeometryInput(null);
      setErrors({});
      setNotice({ kind: 'message', reason: 'position-reverted' });
      return;
    }
    if (!changeDraft({ type: direction === 'undo' ? 'undone' : 'redone' })) return;
    const restored = latestDraft().current;
    adapter.restoreBindings?.(restored.bindings);
    invalidatePhotoPickerContext();
    const selection = selections.current.get(restored.product) ?? {
      viewId,
      selectedId,
      appearanceKey: activePhotoGroup,
    };
    const restoredGroups = getVariantPhotoGroups(restored.product);
    setActivePhotoGroup(
      selection.appearanceKey === null
        ? null
        : restoredGroups.some((group) => group.key === selection.appearanceKey)
          ? selection.appearanceKey
          : (restoredGroups[0]?.key ?? null),
    );
    selectIn(restored.product, selection.viewId, selection.selectedId);
    dispatchWorkspace({ type: 'mode-canceled' });
    setErrors({});
    setInteractionRevision((current) => current + 1);
    setNotice(null);
    setHistoryNotice(direction === 'undo' ? 'change-undone' : 'change-redone');
  }
  const shortcutHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  shortcutHandler.current = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (calibrationEditing && event.key === 'Escape') {
      event.preventDefault();
      cancelCalibration();
      return;
    }
    const dialogOpen = addingView || dialog.kind !== 'closed' || calibrationEditing;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!dialogOpen && dirty) save();
      return;
    }
    if (dialogOpen) return;
    if (event.composedPath().some((node) => node instanceof Element && node.hasAttribute('data-editor-name-field'))) {
      // A completed name edit must not be refocused by a pending add/rename callback.
      if (event.key === 'Enter' && !event.isComposing) nameFocusRevision.current++;
      finishNameEdit(event);
    }
    const editing = event
      .composedPath()
      .some((node) => node instanceof HTMLElement && (node.matches('input,textarea,select') || node.isContentEditable));
    if (event.key === 'Escape' && preview && !editing) {
      event.preventDefault();
      exitSizePreview();
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey || editing) return;
    const key = event.key.toLowerCase();
    if (key === 'z' || key === 'y') {
      event.preventDefault();
      restoreHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
    }
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => shortcutHandler.current(event);
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(() => {
    if (!feedback) return;
    // The host toast is not ours to retire; this only ends the in-page notice and its live-region text.
    const timer = window.setTimeout(() => setNotice(null), FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [notice, feedback]);
  useEffect(() => {
    if (!feedback || !noticeText || !hostToast()) return;
    try {
      hostToast()?.show(noticeText, { duration: FEEDBACK_MS });
    } catch {
      // The live region still announces it.
    }
  }, [notice]);
  function showSize(id: string) {
    if (movementEditing) {
      setNotice({ kind: 'message', reason: 'movement-edit-before-preview' });
      return;
    }
    cancelCalibration();
    cancelDrawingTask();
    if (!view || !placement) return;
    dispatchWorkspace({ type: 'size-preview-toggled', viewId: view.id, placementId: placement.id, sizeId: id });
    if (matchMedia('(max-width: 800px)').matches) {
      setExpandedCanvas(true);
      window.scrollTo({ top: 0 });
    }
  }
  const removedPhotoStep = adapter.removedPhotoStep?.(product);
  const imageMeasurement = view ? measurement(view, placement) : null;
  const goneUpload = issues.find(({ key, reason }) => reason === 'image-unavailable' && adapter.goneUploads?.has(key));
  return (
    <div
      class="placement-workflow"
      ref={main}
      onInputCapture={() => {
        // Typing is one undo step until the field loses focus or the pointer is released, such as on a button.
        startUndoStep();
      }}
      onFocusOut={endUndoStep}
      onPointerDownCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('.placement-canvas')) {
          endUndoStep();
          startUndoStep();
        }
      }}
      onPointerUpCapture={() => queueMicrotask(endUndoStep)}
      onPointerCancelCapture={() => queueMicrotask(endUndoStep)}
    >
      {/* Dialogs stay outside this inert region: a modal must not have an inert ancestor. */}
      <div class="placement-workflow-content" inert={writeBusy || locked() || adapter.readOnly}>
        <span
          class={`placement-announcement ${panel === 'settings' ? 'is-inactive' : ''}`}
          role="status"
          aria-live="polite"
        >
          {feedback && hostToast() ? '' : noticeText}
        </span>
        <span class="placement-announcement" role="status" aria-live="polite">
          {historyNotice === 'change-undone'
            ? translateUi('editor:placementWorkflowPreview.history.changeUndone')
            : historyNotice === 'change-redone'
              ? translateUi('editor:placementWorkflowPreview.history.changeRedone')
              : ''}
        </span>
        {adapter.kind === 'production' && (
          <AdminSaveBar
            dirty={dirty}
            saving={dirty && writeBusy && dialog.kind !== 'publish'}
            canSave={dirty && !writeBusy && !locked() && !adapter.readOnly}
            canDiscard={!writeBusy && !locked()}
            onSave={save}
            onDiscard={discard}
            manageNavigation={false}
          />
        )}
        <s-page heading={product.title} inlineSize="large">
          <s-link slot="breadcrumb-actions" href={returnTo}>
            {translateUi('editor:placementWorkflowPreview.products')}
          </s-link>
          <s-button
            slot="primary-action"
            variant="primary"
            disabled={
              publishedCurrent ||
              !product.views.length ||
              !!adapter.readOnly ||
              !!adapter.publicationBlocked ||
              writeBusy ||
              locked()
            }
            onClick={openPublishReview}
          >
            {translateUi('editor:placementWorkflowPreview.publish')}
          </s-button>
          <s-button
            slot="secondary-actions"
            icon="menu-horizontal"
            accessibilityLabel={translateUi('editor:placementWorkflowPreview.moreActions')}
            commandFor="placement-page-actions"
          >
            {adapter.kind === 'production' ? translateUi('editor:placementWorkflowPreview.moreActions') : null}
          </s-button>
          <s-menu
            id="placement-page-actions"
            accessibilityLabel={translateUi('editor:placementWorkflowPreview.editorActions')}
          >
            <s-button
              disabled={adapter.setupCopyAllowed === false || !product.views.length || calibrationEditing}
              onClick={openSetupCopy}
            >
              {translateUi(
                adapter.setupCopyUpgrade
                  ? 'editor:placementWorkflowPreview.copySetupToProductsProOnly'
                  : 'editor:placementWorkflowPreview.copySetupToProducts',
              )}
            </s-button>
            {adapter.takeOff && (
              <s-button
                tone="critical"
                disabled={!!adapter.publicationBlocked || !!adapter.publicationWait || writeBusy || adapter.pending()}
                onClick={adapter.takeOff}
              >
                {translateUi('editor:placementWorkflowPreview.takeOff.action')}
              </s-button>
            )}
            {adapter.removable && (
              <s-button
                tone="critical"
                disabled={
                  !!adapter.publicationBlocked ||
                  (adapter.live && !!adapter.publicationWait) ||
                  writeBusy ||
                  adapter.pending()
                }
                onClick={() => setRemovingSetup(true)}
              >
                {translateUi('products:removeSetup.action')}
              </s-button>
            )}
            <s-button
              tone="critical"
              disabled={!dirty || !!adapter.readOnly || writeBusy || locked()}
              onClick={() => dispatchDialog({ type: 'discard-requested', id: uid() })}
            >
              {translateUi('editor:placementWorkflowPreview.discardChanges')}
            </s-button>
          </s-menu>
          {/* #996: Shopify's centred save bar covers the leftmost actions; keep Preview next to Publish. */}
          {adapter.preview && (
            <s-button
              slot="secondary-actions"
              variant="secondary"
              icon="external"
              disabled={movementEditing || drawing || calibrationEditing}
              onClick={() => {
                setNotice(null);
                adapter.preview?.(
                  canonicalPlacementDecimals(product, adapter.currency),
                  publishedCurrent,
                  (reason) => {
                    setNotice({ kind: 'customer-preview-failed', reason });
                    setPanel('settings');
                  },
                  activePhoto ? { appearanceGroupKey: activePhoto.key } : {},
                );
              }}
            >
              {translateUi('products:actions.previewInStore')}
            </s-button>
          )}
          {adapter.kind !== 'production' && (
            <s-button
              slot="secondary-actions"
              data-preview-keep-visible
              data-editor-save-draft
              variant="secondary"
              disabled={!dirty || !!adapter.readOnly || writeBusy || locked()}
              onClick={save}
            >
              {translateUi('editor:placementWorkflowPreview.saveDraft')}
            </s-button>
          )}
        </s-page>
        {goneUpload && <UploadedPhotoGoneNotice step={goneUpload} product={product} onChoose={reviewPublishIssue} />}
        {(removedPhotoStep || adapter.livePhotoRemoved) && (
          <ProductPhotoRemovedNotice
            step={removedPhotoStep}
            live={!!adapter.livePhotoRemoved}
            onChoose={reviewPublishIssue}
          />
        )}
        {!!adapter.reviews?.length && (
          // biome-ignore lint/a11y/useSemanticElements: keep the rendered markup unchanged for the App Store walk-through; a <section> would change the DOM.
          <div
            class="placement-method-review"
            role="region"
            aria-label={translateUi('editor:placementWorkflowPreview.realReviewMethods')}
          >
            <s-banner tone="warning">
              {translateUi('editor:placementWorkflowPreview.realReviewMethods')}
              {adapter.reviews.map((review) => (
                <s-stack direction="inline" gap="small" key={review.methodId}>
                  <s-text>{review.name}</s-text>
                  <s-button
                    disabled={!!adapter.readOnly || writeBusy || locked()}
                    onClick={() => {
                      if (adapter.readOnly || writeBusyRef.current || locked()) return;
                      const next = adapter.reviewMethod?.(latestDraft().current.product, review.methodId, 'keep');
                      if (next) setProduct(next);
                    }}
                  >
                    {translateUi('editor:placementWorkflowPreview.realKeepMethod')}
                  </s-button>
                  <s-button
                    disabled={!!adapter.readOnly || writeBusy || locked()}
                    onClick={() => {
                      if (adapter.readOnly || writeBusyRef.current || locked()) return;
                      const next = adapter.reviewMethod?.(latestDraft().current.product, review.methodId, 'remove');
                      if (next) setProduct(next);
                    }}
                  >
                    {translateUi('editor:placementWorkflowPreview.realRemoveMethod')}
                  </s-button>
                </s-stack>
              ))}
            </s-banner>
          </div>
        )}
        {/* Local host bridge. Production host integration is deliberately separate. */}
        <div data-preview-editor-chrome hidden>
          <s-button
            data-editor-control="panels"
            icon="layout-sidebar-left"
            accessibilityLabel={translateUi(
              outlineHidden
                ? 'editor:placementWorkflowPreview.showViewsAndPlacements'
                : 'editor:placementWorkflowPreview.hideViewsAndPlacements',
            )}
            disabled={!view}
            onClick={() => setOutlineHidden((hidden) => !hidden)}
          />
          <s-button
            data-editor-control="undo"
            icon="undo"
            accessibilityLabel={translateUi('editor:placementWorkflowPreview.undo')}
            disabled={movementEditing || calibrationEditing || (!geometryInput && !draft.past.length)}
            onClick={() => restoreHistory('undo')}
          />
          <s-button
            data-editor-control="redo"
            icon="redo"
            accessibilityLabel={translateUi('editor:placementWorkflowPreview.redo')}
            disabled={movementEditing || calibrationEditing || !!geometryInput || !draft.future.length}
            onClick={() => restoreHistory('redo')}
          />
        </div>
        {/* s-page is hidden here (App Bridge shows its title and actions), so the editor is the main landmark (#978). */}
        <main
          class={`placement-editor ${!view ? 'is-empty' : ''} ${view && outlineHidden ? 'is-outline-hidden' : ''}`}
          data-placement-editor
        >
          <div
            class="placement-mobile-tabs"
            role="tablist"
            aria-label={translateUi('editor:placementWorkflowPreview.editorPanels')}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === 'Home'
                  ? 'placements'
                  : event.key === 'End'
                    ? 'settings'
                    : panel === 'placements'
                      ? 'settings'
                      : 'placements';
              setPanel(next);
              event.currentTarget.querySelector<HTMLButtonElement>(`[data-panel="${next}"]`)?.focus();
            }}
          >
            <button
              type="button"
              role="tab"
              id="placement-outline-tab"
              data-panel="placements"
              tabIndex={panel === 'placements' ? 0 : -1}
              aria-selected={panel === 'placements'}
              aria-controls="placement-outline"
              onClick={() => {
                setPanel('placements');
                if (view) setExpandedViews((current) => (current.includes(view.id) ? current : [...current, view.id]));
              }}
            >
              {translateUi('editor:placementWorkflowPreview.viewsPlacements')}
            </button>
            <button
              type="button"
              role="tab"
              id="placement-settings-tab"
              data-panel="settings"
              disabled={!view}
              tabIndex={panel === 'settings' ? 0 : -1}
              aria-selected={panel === 'settings'}
              aria-controls="placement-properties"
              onClick={() => setPanel('settings')}
            >
              {translateUi('editor:placementWorkflowPreview.settings')}
            </button>
          </div>
          {/* The outline's heading says this on wide screens; here it is said beside either tab. */}
          <div class="placement-narrow-status" data-setup-status="">
            {setupStatus}
          </div>
          <div
            id="placement-outline"
            inert={wideEditor && !!view && outlineHidden}
            class={`placement-outline ${panel === 'placements' ? 'is-mobile-active' : ''}`}
            role="tabpanel"
            aria-labelledby="placement-outline-tab"
            aria-label={translateUi('editor:placementWorkflowPreview.viewsAndPlacements')}
          >
            <div class="placement-panel-heading">
              <s-heading>{translateUi('editor:placementWorkflowPreview.viewsPlacements')}</s-heading>
              <s-text color="subdued">{setupStatus}</s-text>
            </div>
            <div class="placement-outline-summary">
              <span>
                {translateUi('editor:placementWorkflowPreview.outlineSummary', {
                  views: translateUi('editor:placementWorkflowPreview.viewCount', {
                    count: product.views.length,
                    formattedCount: new Intl.NumberFormat(formatLocale).format(product.views.length),
                  }),
                  placements: placementCount(count),
                })}
              </span>
              {hiddenInShopify && (
                <s-badge>
                  {translateUi(
                    adapter.shopifyStatus === 'DRAFT'
                      ? 'products:shopifyStatus.draft'
                      : 'products:shopifyStatus.archived',
                  )}
                </s-badge>
              )}
              <AdminMenuButton
                variant="tertiary"
                icon="menu-horizontal"
                accessibilityLabel={translateUi('editor:placementWorkflowPreview.outlineActions')}
                commandFor="placement-outline-menu"
                command="--show"
              />
              <s-menu
                id="placement-outline-menu"
                accessibilityLabel={translateUi('editor:placementWorkflowPreview.outlineActions')}
              >
                <s-button
                  disabled={!!outlineSearch}
                  onClick={() => setExpandedViews(product.views.map((item) => item.id))}
                >
                  {translateUi('editor:placementWorkflowPreview.expandAllViews')}
                </s-button>
                <s-button disabled={!!outlineSearch} onClick={collapseOtherViews}>
                  {translateUi('editor:placementWorkflowPreview.collapseOtherViews')}
                </s-button>
              </s-menu>
            </div>
            {hiddenInShopify && (
              <s-box paddingInline="base" paddingBlockEnd="small">
                <s-text color="subdued">{translateUi('editor:placementWorkflowPreview.productNotActive')}</s-text>
              </s-box>
            )}
            {(count > 8 || product.views.length > 6 || outlineQuery) && (
              <div class="placement-outline-search">
                <s-search-field
                  label={translateUi('editor:placementWorkflowPreview.searchViewsAndPlacements')}
                  labelAccessibilityVisibility="exclusive"
                  placeholder={translateUi('editor:placementWorkflowPreview.searchViewsAndPlacements')}
                  value={outlineQuery}
                  onInput={(event) => setOutlineQuery(event.currentTarget.value)}
                />
              </div>
            )}
            <div class="placement-outline-body">
              {outlineItems.map(({ view: item, areas }) => (
                <div class="placement-view-group" key={item.id}>
                  <fieldset
                    aria-label={translateUi('editor:placementWorkflowPreview.viewAccessibilityName', {
                      viewName: item.name || translateUi('editor:placementWorkflowPreview.unnamedView'),
                    })}
                    data-outline-sort-kind="view"
                    data-outline-sort-id={item.id}
                    class={`placement-view-heading ${view?.id === item.id && !placement ? 'is-selected' : ''}${outlineSort.dropClass({ kind: 'view', id: item.id })}${outlineSort.draggingClass({ kind: 'view', id: item.id })}`}
                  >
                    <button
                      type="button"
                      class="placement-disclosure"
                      aria-label={translateUi(
                        outlineSearch || expandedViews.includes(item.id)
                          ? 'editor:placementWorkflowPreview.collapseView'
                          : 'editor:placementWorkflowPreview.expandView',
                        { viewName: item.name },
                      )}
                      aria-expanded={!!outlineSearch || expandedViews.includes(item.id)}
                      aria-controls={`view-placements-${item.id}`}
                      disabled={!!outlineSearch}
                      onClick={() => toggleViewExpansion(item)}
                    >
                      <s-icon
                        type={outlineSearch || expandedViews.includes(item.id) ? 'chevron-down' : 'chevron-right'}
                      />
                    </button>
                    <button
                      class="placement-view"
                      type="button"
                      data-outline-select-view-id={item.id}
                      aria-current={view?.id === item.id && !placement ? 'true' : undefined}
                      onClick={() => select(item, null, true)}
                      onDblClick={() => rename(item, null)}
                      onKeyDown={(event) => {
                        if (event.key === 'F2') {
                          event.preventDefault();
                          rename(item, null);
                        }
                      }}
                    >
                      {resolveVariantPhotoView(product, item.id, activePhoto?.key).view.imageUrl ? (
                        <img
                          src={resolveVariantPhotoView(product, item.id, activePhoto?.key).view.imageUrl}
                          width="20"
                          height="20"
                          alt=""
                        />
                      ) : (
                        <s-icon type="image" />
                      )}
                      <AdminTruncatedLabel
                        text={item.name || translateUi('editor:placementWorkflowPreview.unnamedView')}
                      />
                      <span class="placement-count">
                        <s-text color="subdued" accessibilityVisibility="hidden">
                          {new Intl.NumberFormat(formatLocale).format(item.placements.length)}
                        </s-text>
                        <s-text accessibilityVisibility="exclusive">{placementCount(item.placements.length)}</s-text>
                      </span>
                    </button>
                    {outlineMark(item.id, () => select(item, null, true))}
                    {outlineActions(
                      { kind: 'view', id: item.id },
                      item.name || translateUi('editor:placementWorkflowPreview.unnamedView'),
                    )}
                    {dragHandle(
                      { kind: 'view', id: item.id },
                      item.name || translateUi('editor:placementWorkflowPreview.unnamedView'),
                    )}
                  </fieldset>
                  <div
                    class="placement-children"
                    id={`view-placements-${item.id}`}
                    hidden={!outlineSearch && !expandedViews.includes(item.id)}
                  >
                    {areas.map((area) => {
                      const areaMm = measuredPhoto(item) && printAreaMm(item, area.rect, 100);
                      const rowSize = areaMm && centimetres(areaMm, formatLocale);
                      const sizeLabel = rowSize
                        ? translateUi('editor:placementWorkflowPreview.approximateDimensions', { size: rowSize })
                        : '';
                      return (
                        <fieldset
                          aria-label={translateUi('editor:placementWorkflowPreview.placementAccessibilityName', {
                            placementName: area.name || translateUi('editor:placementWorkflowPreview.unnamedPlacement'),
                          })}
                          data-outline-sort-kind="placement"
                          data-outline-sort-id={area.id}
                          data-outline-sort-view-id={item.id}
                          class={`placement-row-shell${view?.id === item.id && selectedId === area.id ? ' is-selected' : ''}${outlineSort.dropClass({ kind: 'placement', id: area.id, viewId: item.id })}${outlineSort.draggingClass({ kind: 'placement', id: area.id, viewId: item.id })}`}
                          key={area.id}
                        >
                          <button
                            type="button"
                            class={`placement-row ${rowSize ? 'has-estimate' : ''} ${view?.id === item.id && selectedId === area.id ? 'is-selected' : ''}`}
                            aria-description={
                              sizeLabel
                                ? translateUi('editor:placementWorkflowPreview.estimatedFullArtworkArea', {
                                    dimensions: sizeLabel,
                                  })
                                : undefined
                            }
                            data-outline-select-placement-id={area.id}
                            aria-pressed={view?.id === item.id && selectedId === area.id}
                            onClick={() => select(item, area.id, true)}
                            onDblClick={() => rename(item, area.id)}
                            onKeyDown={(event) => {
                              if (event.key === 'F2') {
                                event.preventDefault();
                                rename(item, area.id);
                              }
                            }}
                            key={area.id}
                          >
                            <span
                              class="placement-color-dot"
                              style={{ backgroundColor: placementColor(area.id).stroke }}
                              aria-hidden="true"
                            />
                            <AdminTruncatedLabel
                              className="placement-row-label"
                              text={area.name || translateUi('editor:placementWorkflowPreview.unnamedPlacement')}
                            />
                            {sizeLabel && (
                              <span
                                class="placement-row-dimensions"
                                aria-hidden="true"
                                title={translateUi('editor:placementWorkflowPreview.estimatedFullArtworkArea', {
                                  dimensions: sizeLabel,
                                })}
                              >
                                {sizeLabel}
                              </span>
                            )}
                          </button>
                          {outlineMark(area.id, () => select(item, area.id, true))}
                          {outlineActions(
                            { kind: 'placement', id: area.id, viewId: item.id },
                            area.name || translateUi('editor:placementWorkflowPreview.unnamedPlacement'),
                          )}
                          {dragHandle(
                            { kind: 'placement', id: area.id, viewId: item.id },
                            area.name || translateUi('editor:placementWorkflowPreview.unnamedPlacement'),
                          )}
                        </fieldset>
                      );
                    })}
                    {!outlineSearch && (
                      <button class="placement-add" type="button" onClick={() => add(item)}>
                        <s-icon type="plus-circle" tone="info" />
                        <span>{translateUi('editor:placementWorkflowPreview.addPlacement')}</span>
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {outlineSearch && !outlineItems.length && (
                <div class="placement-outline-empty">
                  <s-text>{translateUi('editor:placementWorkflowPreview.noViewsOrPlacementsFound')}</s-text>
                  <s-button variant="tertiary" onClick={() => setOutlineQuery('')}>
                    {translateUi('editor:placementWorkflowPreview.clearSearch')}
                  </s-button>
                </div>
              )}
              {outlineSearch &&
                view &&
                !outlineItems.some(
                  (item) =>
                    item.view.id === view.id && (!placement || item.areas.some((area) => area.id === placement.id)),
                ) && (
                  <div class="placement-outline-empty">
                    <s-text color="subdued">
                      {translateUi('editor:placementWorkflowPreview.currentSelectionIsHiddenBySearch')}
                    </s-text>
                    <s-button variant="tertiary" onClick={() => setOutlineQuery('')}>
                      {translateUi('editor:placementWorkflowPreview.showSelection')}
                    </s-button>
                  </div>
                )}
            </div>
            <div class="placement-outline-footer">
              <s-button data-outline-add-view variant="tertiary" icon="plus" onClick={() => openViewDialog()}>
                {translateUi('editor:placementWorkflowPreview.addView')}
              </s-button>
            </div>
          </div>
          <section
            class={`placement-workspace ${expandedCanvas ? 'is-expanded' : ''}`}
            aria-label={translateUi('editor:placementWorkflowPreview.garmentPreview')}
            data-preview-mode={preview}
          >
            <div
              class={`placement-canvas-toolbar ${photoGroups.length ? 'has-variant-photos' : ''} ${preview && placement && placement.sizes.length > 1 ? 'is-size-preview' : ''} ${movementEditing || drawing || calibrationEditing ? 'is-editing-task' : ''}`}
            >
              <div>
                {adapter.kind === 'production' && (
                  <>
                    {wideEditor && (
                      <s-button
                        variant="tertiary"
                        icon="layout-sidebar-left"
                        interestFor="placement-panel-toggle-help"
                        accessibilityLabel={translateUi(
                          outlineHidden
                            ? 'editor:placementWorkflowPreview.showViewsAndPlacements'
                            : 'editor:placementWorkflowPreview.hideViewsAndPlacements',
                        )}
                        disabled={!view || writeBusy || locked()}
                        onClick={() => setOutlineHidden((hidden) => !hidden)}
                      />
                    )}
                    <s-button
                      variant="tertiary"
                      icon="undo"
                      interestFor="placement-undo-help"
                      accessibilityLabel={translateUi('editor:placementWorkflowPreview.undo')}
                      disabled={
                        movementEditing ||
                        calibrationEditing ||
                        writeBusy ||
                        locked() ||
                        (!geometryInput && !draft.past.length)
                      }
                      onClick={() => restoreHistory('undo')}
                    />
                    <s-button
                      variant="tertiary"
                      icon="redo"
                      interestFor="placement-redo-help"
                      accessibilityLabel={translateUi('editor:placementWorkflowPreview.redo')}
                      disabled={
                        movementEditing ||
                        calibrationEditing ||
                        writeBusy ||
                        locked() ||
                        !!geometryInput ||
                        !draft.future.length
                      }
                      onClick={() => restoreHistory('redo')}
                    />
                    {wideEditor && (
                      <s-tooltip id="placement-panel-toggle-help">
                        {translateUi(
                          outlineHidden
                            ? 'editor:placementWorkflowPreview.showViewsAndPlacements'
                            : 'editor:placementWorkflowPreview.hideViewsAndPlacements',
                        )}
                      </s-tooltip>
                    )}
                    <s-tooltip id="placement-undo-help">
                      {translateUi('editor:placementWorkflowPreview.undo')}
                    </s-tooltip>
                    <s-tooltip id="placement-redo-help">
                      {translateUi('editor:placementWorkflowPreview.redo')}
                    </s-tooltip>
                  </>
                )}
                {view && placement && !movementEditing && !drawing && !calibrationEditing ? (
                  <AdminResourceName text={view.name}>
                    {({ textRef, interestFor, tooltip }) => (
                      <>
                        <s-button
                          data-placement-view-overview
                          variant="tertiary"
                          icon="chevron-left"
                          interestFor={interestFor}
                          accessibilityLabel={translateUi('editor:placementWorkflowPreview.showAllPlacementsInView', {
                            viewName: view.name,
                          })}
                          onClick={() => select(view, null, true)}
                        >
                          <div class="placement-view-overview-label" ref={textRef}>
                            {view.name}
                          </div>
                        </s-button>
                        {tooltip}
                      </>
                    )}
                  </AdminResourceName>
                ) : (
                  <span class="placement-canvas-title">
                    {view && placement && (movementEditing || drawing || calibrationEditing)
                      ? `${view.name} · ${placement.name}`
                      : (view?.name ?? translateUi('editor:placementWorkflowPreview.productSetup'))}
                  </span>
                )}
                {view && (
                  <span class="placement-toolbar-caption">
                    {preview
                      ? translateUi('editor:placementWorkflowPreview.sampleArtwork')
                      : calibrationEditing
                        ? translateUi('editor:placementWorkflowPreview.imageScale')
                        : movementEditing
                          ? translateUi('editor:placementWorkflowPreview.movementArea')
                          : drawing
                            ? translateUi('editor:placementWorkflowPreview.artworkArea')
                            : (placement?.name ??
                              (view.placements.length
                                ? translateUi('editor:placementWorkflowPreview.allPlacements')
                                : // On a phone the view's name gets the room.
                                  !phoneEditor && translateUi('editor:placementWorkflowPreview.viewSettings')))}
                  </span>
                )}
              </div>
              <div class="placement-canvas-actions">
                {view && photoGroups.length > 0 && (
                  <>
                    <VariantPhotoSelector
                      product={product}
                      value={activePhoto?.key ?? null}
                      onChange={choosePhotoGroup}
                      disabled={movementEditing || drawing || calibrationEditing}
                    />
                    {!preview && !movementEditing && !drawing && !calibrationEditing && (
                      <s-button
                        variant="tertiary"
                        icon="image"
                        accessibilityLabel={translateUi('editor:placementWorkflowPreview.variantImages')}
                        data-variant-images-action
                        onClick={() => {
                          if (select(view, null, true)) {
                            nameFocusRevision.current++;
                            requestAnimationFrame(() => {
                              const target = document.querySelector<HTMLElement>('[data-variant-photo-panel]');
                              scrollInPage(target, 'start');
                              target?.focus({ preventScroll: true });
                            });
                          }
                        }}
                      >
                        <span class="placement-toolbar-action-label">
                          {translateUi('editor:placementWorkflowPreview.images')}
                        </span>
                      </s-button>
                    )}
                  </>
                )}
                {view && !view.placements.length && (
                  <s-button
                    icon="plus"
                    variant="secondary"
                    accessibilityLabel={translateUi('editor:placementWorkflowPreview.addPlacement')}
                    onClick={() => add(view)}
                  >
                    {!phoneEditor && (
                      <s-text fontSize="small" data-toolbar-action-label>
                        {translateUi('editor:placementWorkflowPreview.addPlacement')}
                      </s-text>
                    )}
                  </s-button>
                )}
                {view && (placement || preview) && !movementEditing && !drawing && !calibrationEditing && (
                  <s-button
                    variant="secondary"
                    icon={preview ? 'edit' : 'view'}
                    accessibilityLabel={translateUi(
                      preview
                        ? 'editor:placementWorkflowPreview.exitPreview'
                        : 'editor:placementWorkflowPreview.preview',
                    )}
                    disabled={movementEditing || (!placement && !preview)}
                    onClick={() => {
                      cancelCalibration();
                      cancelDrawingTask();
                      if (preview) exitSizePreview();
                      else if (view && placement) {
                        const sizeId = previewSize?.id ?? placement.sizes[0]?.id;
                        if (sizeId)
                          dispatchWorkspace({
                            type: 'size-preview-selected',
                            viewId: view.id,
                            placementId: placement.id,
                            sizeId,
                          });
                      }
                    }}
                  >
                    <span class="placement-toolbar-action-label">
                      {translateUi(
                        preview
                          ? 'editor:placementWorkflowPreview.exitPreview'
                          : 'editor:placementWorkflowPreview.preview',
                      )}
                    </span>
                  </s-button>
                )}
                {preview && placement && placement.sizes.length > 1 && (
                  <div class="placement-size-selector">
                    <span aria-hidden="true">{translateUi('editor:placementWorkflowPreview.size')}</span>
                    <div class="placement-size-field">
                      <s-select
                        label={translateUi('editor:placementWorkflowPreview.previewSize')}
                        labelAccessibilityVisibility="exclusive"
                        value={previewSize?.id ?? ''}
                        onChange={(event) => {
                          if (view && placement)
                            dispatchWorkspace({
                              type: 'size-preview-selected',
                              viewId: view.id,
                              placementId: placement.id,
                              sizeId: event.currentTarget.value,
                            });
                        }}
                      >
                        {placement.sizes.map((size) => (
                          <s-option key={size.id} value={size.id}>
                            {size.name}
                          </s-option>
                        ))}
                      </s-select>
                    </div>
                  </div>
                )}
                {movementEditing ? (
                  <>
                    <s-button
                      variant="secondary"
                      disabled={
                        !movementDraft ||
                        drawing ||
                        !placement ||
                        !movementRectContainsPlacementRect(movementDraft, placement.rect)
                      }
                      onClick={completeMovementAreaEdit}
                    >
                      {translateUi('editor:placementWorkflowPreview.done')}
                    </s-button>
                    <s-button variant="tertiary" onClick={cancelMovementAreaEdit}>
                      {translateUi('editor:placementWorkflowPreview.cancel')}
                    </s-button>
                  </>
                ) : drawing ? (
                  <s-button variant="tertiary" onClick={cancelDrawingTask}>
                    {translateUi('editor:placementWorkflowPreview.cancelDrawing')}
                  </s-button>
                ) : null}
                <span class="placement-expand">
                  <s-button
                    variant="tertiary"
                    icon={expandedCanvas ? 'minimize' : 'maximize'}
                    accessibilityLabel={translateUi(
                      expandedCanvas
                        ? 'editor:placementWorkflowPreview.reduceCanvas'
                        : 'editor:placementWorkflowPreview.expandCanvas',
                    )}
                    onClick={() => setExpandedCanvas((current) => !current)}
                  />
                </span>
              </div>
            </div>
            {view && activePhoto && photoView?.needsAlignmentReview && photoView.status === 'ready' && (
              <div class="placement-variant-review">
                <s-stack direction="inline" gap="small" alignItems="center">
                  <s-text>
                    {translateUi('editor:placementWorkflowPreview.checkAppearanceOnView', {
                      appearanceName: activePhoto.label,
                      viewName: view.name,
                    })}
                  </s-text>
                  <s-button
                    data-confirm-variant-alignment
                    disabled={!canvasPhotoReady}
                    onClick={() => {
                      setProduct((current) => confirmVariantPhotoAlignment(current, view.id, activePhoto.key));
                      requestAnimationFrame(() =>
                        document.querySelector<HTMLElement>('[data-variant-images-action]')?.focus(),
                      );
                    }}
                  >
                    {translateUi('editor:placementWorkflowPreview.confirmAlignment')}
                  </s-button>
                </s-stack>
              </div>
            )}
            {view && canvasView?.imageUrl ? (
              <PlacementCanvas
                key={`${canvasView.imageUrl}:${canvasPhotoLoad?.retries ?? 0}`}
                view={canvasView}
                onImageStatus={(status) => {
                  if (status === 'ready' || status === 'image-error')
                    photoLoadStatus(canvasView.imageUrl, status === 'image-error', 'canvas');
                  setCanvasShows(status === 'ready' ? canvasView.imageUrl : '');
                }}
                selectedId={selectedId}
                preview={preview}
                editingLocked={movementEditing}
                interactionRevision={interactionRevision}
                sizePercent={decimalOrNaN(previewSize?.widthPercent ?? '100')}
                sizeHeightPercent={decimalOrNaN(previewSize?.heightPercent ?? previewSize?.widthPercent ?? '100')}
                movementRect={movementEditing ? movementDraft : null}
                drawing={drawing}
                drawTarget={drawingTarget === 'movement' ? 'movement' : 'artwork'}
                measuring={calibrationEditing}
                measurementLine={calibrationEditing ? measurementLine : null}
                measurementControls={
                  workspaceMode.kind === 'measuring' && (measurementLine || measurementCoordinates) ? (
                    <PlacementMeasurementControls
                      measurement={workspaceMode}
                      calibrated={!!calibration}
                      dispatch={dispatchWorkspace}
                      onApply={applyMeasurement}
                      onCancel={cancelCalibration}
                      onClear={clearMeasurement}
                    />
                  ) : null
                }
                measurementCoordinates={measurementCoordinates}
                onEnterMeasureCoordinates={() => {
                  dispatchWorkspace({ type: 'measurement-coordinates-toggled', open: true });
                  nameFocusRevision.current++;
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => {
                      main.current
                        ?.querySelector<HTMLElement>('.placement-calibration-form s-text-field[name="measurement-a-x"]')
                        ?.focus();
                    }),
                  );
                }}
                onMeasure={(line, pointerType) => {
                  dispatchWorkspace({ type: 'measurement-drawn', line });
                  if (pointerType === 'mouse' && matchMedia('(min-width: 801px)').matches)
                    requestAnimationFrame(() => {
                      main.current
                        ?.querySelector<HTMLElement>('.placement-calibration-form s-text-field')
                        ?.focus({ preventScroll: true });
                    });
                }}
                onStartMeasure={canvasView.imageUrl === view?.imageUrl ? measureViewImage : undefined}
                onCancelMeasure={cancelCalibration}
                onCancelDraw={cancelDrawingTask}
                onDraw={(rect): CanvasDrawFailure | undefined => {
                  if (drawingTarget === 'movement') {
                    if (!placement) return 'placement-required';
                    if (!movementRectContainsPlacementRect(rect, placement.rect)) {
                      dispatchWorkspace({
                        type: 'movement-error',
                        viewId: view.id,
                        placementId: placement.id,
                        reason: 'movement-must-contain-artwork',
                      });
                      return 'movement-must-contain-artwork';
                    }
                    dispatchWorkspace({
                      type: 'movement-drawn',
                      viewId: view.id,
                      placementId: placement.id,
                      draft: rect,
                    });
                    const movementKey = `views.${view.id}.placements.${placement.id}.movementRect`;
                    setErrors((current) => {
                      const remaining = { ...current };
                      delete remaining[movementKey];
                      return remaining;
                    });
                    if (
                      (notice?.kind === 'publication-issue' && notice.issue.key === movementKey) ||
                      (errors[movementKey] &&
                        Object.keys(errors).length === 1 &&
                        notice?.kind === 'message' &&
                        notice.reason === 'invalid-setup')
                    )
                      setNotice(null);
                    return undefined;
                  }
                  patchPlacement({ rect });
                  dispatchWorkspace({ type: 'placement-drawing-canceled' });
                  return undefined;
                }}
                onSelect={(id) => select(view, id, true)}
                onRect={(id, rect) => changeArtworkRect(id, rect)}
              />
            ) : view ? (
              <div class="placement-start">
                <s-empty-state heading={translateUi('editor:placementWorkflowPreview.chooseAnImageForThisView')}>
                  <s-icon slot="graphic" type="image-add" />
                  <s-text slot="subheading">
                    {activePhoto
                      ? translateUi('editor:placementWorkflowPreview.addImageForAppearance', {
                          viewName: view.name,
                          appearanceName: activePhoto.label,
                        })
                      : translateUi('editor:placementWorkflowPreview.copiedViewImageGuidance', {
                          viewName: view.name,
                        })}
                  </s-text>
                  <s-button
                    slot="primary-action"
                    variant="primary"
                    onClick={() => (activePhoto ? openVariantImagePicker([activePhoto.key]) : openViewDialog(true))}
                  >
                    {translateUi('editor:placementWorkflowPreview.chooseImage')}
                  </s-button>
                </s-empty-state>
              </div>
            ) : (
              <div class="placement-start">
                {/* Without a view the settings panel, where a notice otherwise stands, is not shown. */}
                {noticeBanner}
                <div class="placement-start-guide">
                  <div class="placement-start-image">
                    <s-image
                      src="/illustrations/shopify/empty-records.png"
                      alt=""
                      aspectRatio="1/1"
                      objectFit="contain"
                    />
                  </div>
                  <div class="placement-start-copy">
                    <s-heading fontSize="large">
                      {translateUi('editor:placementWorkflowPreview.addYourFirstProductView')}
                    </s-heading>
                    <p class="placement-start-description">
                      {translateUi('editor:placementWorkflowPreview.chooseAProductPhotoToGetStarted')}
                    </p>
                    <s-button variant="primary" onClick={() => openViewDialog()}>
                      {translateUi('editor:placementWorkflowPreview.addView')}
                    </s-button>
                  </div>
                </div>
              </div>
            )}
          </section>
          <div
            id="placement-properties"
            class={`placement-properties ${panel === 'settings' ? 'is-mobile-active' : ''}`}
            role="tabpanel"
            aria-labelledby="placement-settings-tab"
            aria-label={translateUi('editor:placementWorkflowPreview.placementSettings')}
          >
            <div class="placement-panel-heading">
              {view && (
                <>
                  <button
                    type="button"
                    class="placement-object-name"
                    aria-label={translateUi('editor:placementWorkflowPreview.renameItem', {
                      itemName: placement
                        ? placement.name || translateUi('editor:placementWorkflowPreview.unnamedPlacement')
                        : view.name || translateUi('editor:placementWorkflowPreview.unnamedView'),
                    })}
                    title={translateUi('editor:placementWorkflowPreview.rename')}
                    onClick={() => focusName()}
                  >
                    <s-icon type={placement ? 'location' : 'image'} />
                    <AdminTruncatedLabel
                      text={
                        placement
                          ? placement.name || translateUi('editor:placementWorkflowPreview.unnamedPlacement')
                          : view.name || translateUi('editor:placementWorkflowPreview.unnamedView')
                      }
                    />
                  </button>
                  {selectedProblem && (
                    <div class="placement-heading-problem">
                      {problemIcon(selectedProblem.broken)}
                      <AdminTruncatedLabel text={selectedProblem.texts[0] ?? ''} />
                    </div>
                  )}
                  <AdminMenuButton
                    data-inspector-actions
                    icon="menu-horizontal"
                    variant="tertiary"
                    accessibilityLabel={translateUi(
                      placement
                        ? 'editor:placementWorkflowPreview.moreActionsForSelectedPlacement'
                        : 'editor:placementWorkflowPreview.moreActionsForSelectedView',
                    )}
                    commandFor="placement-inspector-actions"
                    interestFor="placement-inspector-actions-help"
                  />
                </>
              )}
            </div>
            {view && (
              <div class="placement-control-overlays">
                <s-tooltip id="placement-inspector-actions-help">
                  {translateUi('editor:placementWorkflowPreview.moreActions')}
                </s-tooltip>
                <s-menu
                  id="placement-inspector-actions"
                  accessibilityLabel={translateUi('editor:placementWorkflowPreview.selectedItemActions')}
                >
                  {itemMenuItems(
                    placement
                      ? { kind: 'placement', id: placement.id, viewId: view.id }
                      : { kind: 'view', id: view.id },
                    'inspector',
                  )}
                </s-menu>
              </div>
            )}
            {view?.needsAlignmentReview && (
              <div class="placement-alignment-review">
                <s-text>
                  {view.imageUrl
                    ? view.placements.some((area) => area.customPlacementAllowed)
                      ? translateUi('editor:placementWorkflowPreview.checkArtworkAndMovementAreas')
                      : translateUi('editor:placementWorkflowPreview.checkArtworkAreas')
                    : translateUi('editor:placementWorkflowPreview.chooseImageForCopiedView')}
                </s-text>
                <s-button
                  variant="tertiary"
                  data-field-invalid={!!errors[`views.${view.id}.alignment`]}
                  onClick={() => (view.imageUrl ? patchView({ needsAlignmentReview: false }) : openViewDialog(true))}
                >
                  {translateUi(
                    view.imageUrl
                      ? 'editor:placementWorkflowPreview.markAlignmentReviewed'
                      : 'editor:placementWorkflowPreview.chooseImage',
                  )}
                </s-button>
              </div>
            )}
            {view && noticeBanner}
            {placement && view ? (
              <div class="placement-properties-body" key={placement.id}>
                <section class="placement-property-section">
                  <s-text-field
                    label={translateUi('editor:placementWorkflowPreview.placementName')}
                    data-editor-name-field
                    name="placement-name"
                    value={placement.name}
                    maxLength={80}
                    required
                    error={fieldError('name')}
                    data-field-invalid={!!fieldError('name')}
                    onInput={(event) => patchPlacement({ name: event.currentTarget.value })}
                  />
                  <s-text color="subdued">
                    {translateUi('editor:placementWorkflowPreview.shownToCustomersWhenChoosingAPlacement')}
                  </s-text>
                </section>
                <section class="placement-property-section">
                  <div class="placement-section-label placement-section-label-artwork">
                    <s-heading>{translateUi('editor:placementWorkflowPreview.artworkArea')}</s-heading>
                    <s-button
                      variant="tertiary"
                      disabled={movementEditing}
                      onClick={() => {
                        cancelCalibration();
                        exitSizePreview();
                        if (drawing) cancelDrawingTask();
                        else
                          dispatchWorkspace({
                            type: 'placement-drawing-started',
                            viewId: view.id,
                            placementId: placement.id,
                          });
                        if (!drawing && matchMedia('(max-width: 800px)').matches) {
                          setExpandedCanvas(true);
                          window.scrollTo({ top: 0 });
                        }
                      }}
                    >
                      {translateUi(
                        movementEditing
                          ? 'editor:placementWorkflowPreview.drawArtworkArea'
                          : drawing
                            ? 'editor:placementWorkflowPreview.cancelDrawing'
                            : 'editor:placementWorkflowPreview.drawArea',
                      )}
                    </s-button>
                  </div>
                  {photoGroups.length > 0 ? (
                    <div class="placement-variant-area-scope">
                      <s-text color="subdued">
                        {groupAreaScope && activePhoto
                          ? translateUi('editor:placementWorkflowPreview.alignmentForAppearance', {
                              appearanceName: activePhoto.label,
                            })
                          : translateUi('editor:placementWorkflowPreview.sharedArtworkArea')}
                      </s-text>
                      {activePhoto && (
                        <s-button
                          variant="tertiary"
                          disabled={photoView?.status !== 'ready'}
                          onClick={() => {
                            if (!prepareSelectionChange()) return;
                            if (groupAreaScope) {
                              setProduct((current) =>
                                resetVariantPhotoPlacementRect(current, view.id, activePhoto.key, placement.id),
                              );
                              dispatchWorkspace({ type: 'mode-canceled' });
                            } else
                              dispatchWorkspace({
                                type: 'group-area-edit-started',
                                viewId: view.id,
                                placementId: placement.id,
                                groupKey: activePhoto.key,
                              });
                          }}
                        >
                          {groupAreaScope
                            ? translateUi('editor:placementWorkflowPreview.useSharedArea')
                            : translateUi('editor:placementWorkflowPreview.adjustForAppearance', {
                                appearanceName: activePhoto.label,
                              })}
                        </s-button>
                      )}
                    </div>
                  ) : (
                    <s-text color="subdued">
                      {translateUi('editor:placementWorkflowPreview.setsTheMaximumArtworkSizeAndStartingPosition')}
                    </s-text>
                  )}

                  <s-text color="subdued">
                    {translateUi('editor:placementWorkflowPreview.geometryDimensionRange', {
                      formattedMin: new Intl.NumberFormat(formatLocale, { style: 'percent' }).format(minimumRectSize),
                      formattedMax: new Intl.NumberFormat(formatLocale, { style: 'percent' }).format(1),
                    })}
                  </s-text>
                  <div class="placement-fields-grid">
                    {(
                      [
                        ['width', translateUi('editor:placementWorkflowPreview.geometryLabels.width')],
                        ['height', translateUi('editor:placementWorkflowPreview.geometryLabels.height')],
                        ['centerX', translateUi('editor:placementWorkflowPreview.geometryLabels.centerX')],
                        ['centerY', translateUi('editor:placementWorkflowPreview.geometryLabels.centerY')],
                      ] as const
                    ).map(([key, label]) => (
                      <DecimalField
                        key={key}
                        label={label}
                        name={`area-${key}`}
                        disabled={movementEditing}
                        suffix="%"
                        value={
                          geometryInput?.placementId === placement.id && geometryInput.key === key
                            ? geometryInput.value
                            : percentText((displayedRect ?? placement.rect)[key])
                        }
                        error={fieldError(`rect.${key}`)}
                        data-field-invalid={!!fieldError(`rect.${key}`)}
                        onValue={(value) => {
                          const input = { viewId: view.id, placementId: placement.id, key, value };
                          const current = (displayedRect ?? placement.rect)[key];
                          rememberShownPercent(shownPositions.current, positionField(input), current);
                          setGeometryInput(canonicalDecimalText(value) === percentText(current) ? null : input);
                        }}
                        onCommit={(value) => geometry({ viewId: view.id, placementId: placement.id, key, value })}
                      />
                    ))}
                  </div>
                  {imageMeasurement}
                  <s-divider />
                  <div data-placement-positioning>
                    <s-stack gap="base">
                      <s-switch
                        label={translateUi('editor:placementWorkflowPreview.allowCustomersToMoveArtwork')}
                        details={translateUi('editor:placementWorkflowPreview.customerMovementDetails')}
                        checked={placement.customPlacementAllowed}
                        disabled={movementEditing}
                        onChange={(event) => patchPlacement({ customPlacementAllowed: event.currentTarget.checked })}
                      />
                      {placement.customPlacementAllowed && (
                        <div class="placement-movement-settings">
                          {movementEditing ? (
                            <>
                              {!drawing && (
                                <s-button variant="tertiary" onClick={redrawMovementArea}>
                                  {translateUi(
                                    movementDraft
                                      ? 'editor:placementWorkflowPreview.redrawMovementArea'
                                      : 'editor:placementWorkflowPreview.drawMovementArea',
                                  )}
                                </s-button>
                              )}
                              {(movementErrorText || fieldError('movementRect')) && (
                                <s-text tone="critical">{movementErrorText || fieldError('movementRect')}</s-text>
                              )}
                            </>
                          ) : (
                            <>
                              <s-stack
                                direction="inline"
                                gap="small"
                                justifyContent="space-between"
                                alignItems="center"
                              >
                                <s-stack direction="inline" gap="small" alignItems="center">
                                  <s-text>{translateUi('editor:placementWorkflowPreview.movementArea')}</s-text>
                                  <s-badge tone={movementNeedsReview ? 'warning' : 'auto'}>
                                    {!view.imageUrl
                                      ? translateUi('editor:placementWorkflowPreview.movementStatus.noImage')
                                      : !placement.movementRect
                                        ? translateUi('editor:placementWorkflowPreview.movementStatus.areaNeeded')
                                        : movementNeedsReview
                                          ? translateUi('editor:placementWorkflowPreview.movementStatus.reviewArea')
                                          : translateUi('editor:placementWorkflowPreview.movementStatus.areaSet')}
                                  </s-badge>
                                </s-stack>
                                {!view.imageUrl ? (
                                  <s-button
                                    variant="secondary"
                                    accessibilityLabel={translateUi(
                                      'editor:placementWorkflowPreview.chooseImageForThisView',
                                    )}
                                    data-field-invalid={!!fieldError('movementRect')}
                                    onClick={() => openViewDialog(true)}
                                  >
                                    {translateUi('editor:placementWorkflowPreview.chooseImage')}
                                  </s-button>
                                ) : (
                                  <s-button
                                    variant={!placement.movementRect || movementNeedsReview ? 'secondary' : 'tertiary'}
                                    accessibilityLabel={translateUi(
                                      placement.movementRect
                                        ? 'editor:placementWorkflowPreview.editMovementArea'
                                        : 'editor:placementWorkflowPreview.setMovementArea',
                                    )}
                                    data-field-invalid={!!fieldError('movementRect')}
                                    onClick={startMovementAreaEdit}
                                  >
                                    {translateUi(
                                      placement.movementRect
                                        ? 'editor:placementWorkflowPreview.edit'
                                        : 'editor:placementWorkflowPreview.set',
                                    )}
                                  </s-button>
                                )}
                              </s-stack>
                              {!view.imageUrl ? (
                                <s-text color="subdued">
                                  {translateUi(
                                    'editor:placementWorkflowPreview.chooseAnImageForThisViewBeforeSettingAMovementArea',
                                  )}
                                </s-text>
                              ) : (
                                (!placement.movementRect || movementNeedsReview) && (
                                  <s-text color="subdued">
                                    {translateUi(
                                      movementNeedsReview
                                        ? 'editor:placementWorkflowPreview.updateMovementAreaBeforePublish'
                                        : 'editor:placementWorkflowPreview.setMovementBoundaryBeforePublish',
                                    )}
                                  </s-text>
                                )
                              )}
                              {fieldError('movementRect') && (
                                <s-text tone="critical">{fieldError('movementRect')}</s-text>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </s-stack>
                  </div>
                </section>
                <PlacementSizeSettings
                  sizes={placement.sizes}
                  areaMm={
                    view && measuredPhoto(view)
                      ? (width, height) => printAreaMm(view, placement.rect, width, height)
                      : undefined
                  }
                  previewedSizeId={preview ? previewSize?.id : undefined}
                  previewDisabled={movementEditing || drawing || calibrationEditing}
                  fieldError={fieldError}
                  onChange={(sizes) => patchPlacement({ sizes })}
                  onPreview={showSize}
                />
                <PlacementMethodSettings
                  product={product}
                  placement={placement}
                  settings={methodDraft ?? placement}
                  currency={adapter.currency}
                  expandedMethodIds={expandedMethodIds}
                  onExpandedMethodIds={setExpandedMethodIds}
                  fieldError={fieldError}
                  onChange={(change) => {
                    if (!methodDraft) patchPlacement(change);
                  }}
                  onPriceEdited={(sizeId, methodId, amount) =>
                    adapter.priceEdited?.(placement.id, sizeId, methodId, amount)
                  }
                  onManage={openMethodEditor}
                />
                <section class="placement-property-section">
                  <s-heading>{translateUi('editor:placementWorkflowPreview.customerOptions')}</s-heading>
                  <s-switch
                    label={translateUi('editor:placementWorkflowPreview.allowOrdersWithoutArtwork')}
                    details={[
                      translateUi('editor:placementWorkflowPreview.allowOrdersWithoutArtworkDetails'),
                      logoLater === 'upgrade' &&
                        translateUi('editor:placementWorkflowPreview.allowOrdersWithoutArtworkProOnly'),
                      logoLater === 'turn-off' &&
                        translateUi('editor:placementWorkflowPreview.allowOrdersWithoutArtworkProOnlyOn'),
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    checked={placement.logoLaterAllowed}
                    disabled={logoLater === 'upgrade'}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      if (logoLater === 'turn-off' && !checked) focusPlanLink.current = true;
                      patchPlacement({ logoLaterAllowed: checked });
                    }}
                  />
                  {logoLater !== 'available' && (
                    <s-link
                      ref={(element) => {
                        planLink.current = element;
                      }}
                      href="/admin/settings/billing"
                    >
                      {translateUi('editor:placementWorkflowPreview.seePlansInBilling')}
                    </s-link>
                  )}
                </section>
                <div class="placement-property-section placement-remove-action">
                  <s-button
                    tone="critical"
                    variant="tertiary"
                    icon="delete"
                    inlineSize="fill"
                    onClick={() =>
                      requestRemove({ kind: 'placement', id: placement.id, viewId: view.id }, 'inspector-footer')
                    }
                  >
                    {translateUi('editor:placementWorkflowPreview.removePlacement')}
                  </s-button>
                </div>
              </div>
            ) : view ? (
              <div class="placement-properties-body">
                <section class="placement-property-section">
                  <s-text-field
                    label={translateUi('editor:placementWorkflowPreview.viewName')}
                    data-editor-name-field
                    name="view-name"
                    value={view?.name ?? ''}
                    maxLength={60}
                    required
                    error={errorText(`views.${view?.id}.name`)}
                    data-field-invalid={!!errors[`views.${view?.id}.name`]}
                    onInput={(event) => patchView({ name: event.currentTarget.value })}
                  />
                  <s-text color="subdued">
                    {translateUi('editor:placementWorkflowPreview.shownToCustomersForExampleFrontOrBack')}
                  </s-text>
                  <div class="placement-view-image">
                    {view.imageUrl && <img src={view.imageUrl} alt="" width="56" height="64" />}
                    <s-button
                      data-field-invalid={!!errors[`views.${view.id}.imageUrl`]}
                      onClick={() => openViewDialog(true)}
                    >
                      {translateUi(
                        view.imageUrl
                          ? photoGroups.length
                            ? 'editor:placementWorkflowPreview.changeSharedImage'
                            : 'editor:placementWorkflowPreview.changeImage'
                          : 'editor:placementWorkflowPreview.chooseImage',
                      )}
                    </s-button>
                  </div>
                  <s-paragraph>
                    {translateUi(
                      view.placements.length
                        ? 'editor:placementWorkflowPreview.selectPlacementToEditDetails'
                        : 'editor:placementWorkflowPreview.addPlacementToBeginDetails',
                    )}
                  </s-paragraph>
                  <s-button data-add-placement icon="plus" onClick={() => add()}>
                    {translateUi('editor:placementWorkflowPreview.addPlacement')}
                  </s-button>
                </section>
                {product.variantPhotos && (
                  <section class="placement-property-section">
                    <VariantPhotoPanel
                      product={product}
                      viewId={view.id}
                      linkedPhotos={adapter.linkedPhotos}
                      activeGroupKey={activePhoto?.key ?? null}
                      onSelectGroup={choosePhotoGroup}
                      onChange={setProduct}
                      onChooseImage={openVariantImagePicker}
                      onImageStatus={photoLoadStatus}
                      imageLoads={photoLoads}
                      onRetryImage={(url) => dispatchPhotoLoad({ type: 'retrying', url })}
                      onReviewAlignment={reviewAppearanceAlignment}
                    />
                  </section>
                )}
                {imageMeasurement && <section class="placement-property-section">{imageMeasurement}</section>}
                <div class="placement-property-section placement-remove-action">
                  <s-button
                    variant="tertiary"
                    tone="critical"
                    icon="delete"
                    inlineSize="fill"
                    onClick={() => requestRemove({ kind: 'view', id: view.id }, 'inspector-footer')}
                  >
                    {translateUi('editor:placementWorkflowPreview.removeView')}
                  </s-button>
                </div>
              </div>
            ) : null}
          </div>
        </main>
      </div>
      {publishReview && (
        <ProductPublishDialog
          review={publishReview}
          production={production}
          companyPrices={!!adapter.companyPrices}
          published={!!publication?.published}
          hiddenInShopify={hiddenInShopify}
          busy={writeBusy}
          pending={locked()}
          progressing={!!adapter.publicationProgressing}
          wait={adapter.publicationWait}
          checkingWait={checkingWait}
          planFull={
            adapter.planFull && {
              ...adapter.planFull,
              ...(adapter.planFull.choose && { choose: () => void chooseForPlan() }),
            }
          }
          onClose={() => dispatchDialog({ type: 'dialog-closed', id: publishReview.id })}
          onConfirm={confirmPublish}
          onReviewIssue={reviewPublishIssue}
        />
      )}
      {removing && removal && (
        <Dialog
          heading={translateUi(
            removing.kind === 'view'
              ? 'editor:placementWorkflowPreview.removeDialog.viewHeading'
              : 'editor:placementWorkflowPreview.removeDialog.placementHeading',
          )}
          onClose={closeRemove}
          actions={
            <s-button slot="primary-action" tone="critical" variant="primary" onClick={confirmRemove}>
              {translateUi(
                removing.kind === 'view'
                  ? 'editor:placementWorkflowPreview.removeView'
                  : 'editor:placementWorkflowPreview.removePlacement',
              )}
            </s-button>
          }
        >
          {removing.kind === 'placement' && removal.placement ? (
            <s-paragraph>
              {translateUi('editor:placementWorkflowPreview.removeDialog.placementBody', {
                placementName: removal.placement.name,
              })}
            </s-paragraph>
          ) : (
            <s-paragraph>
              {removal.view.placements.length
                ? translateUi('editor:placementWorkflowPreview.removeDialog.viewBody', {
                    viewName: removal.view.name,
                    count: removal.view.placements.length,
                    formattedCount: new Intl.NumberFormat(formatLocale).format(removal.view.placements.length),
                  })
                : translateUi('editor:placementWorkflowPreview.removeDialog.viewBody_noPlacements', {
                    viewName: removal.view.name,
                  })}
            </s-paragraph>
          )}
        </Dialog>
      )}
      {removingSetup && (
        <RemoveSetupDialog
          products={[
            { id: product.id, title: product.title, draftVersion: String(adapter.revision()), live: !!adapter.live },
          ]}
          onClose={() => setRemovingSetup(false)}
          onFinished={(notRemoved) => {
            if (notRemoved.length) return adapter.recheckPublication?.();
            void leavePage({
              href: returnTo,
              saveBarId: productSaveBarId,
              closeDialog: () => setRemovingSetup(false),
              disarm: () => {
                dirtyRef.current = false;
              },
            });
          }}
        />
      )}
      {discarding && (
        <Dialog
          heading={translateUi('editor:placementWorkflowPreview.discardChanges2')}
          onClose={() => {
            if (dialog.kind === 'discard') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
          }}
          actions={
            <s-button slot="primary-action" variant="primary" tone="critical" onClick={discard}>
              {translateUi('editor:placementWorkflowPreview.discardChanges')}
            </s-button>
          }
        >
          <s-paragraph>
            {translateUi('editor:placementWorkflowPreview.yourChangesSinceTheLastSaveWillBeLost')}
          </s-paragraph>
        </Dialog>
      )}
      {leaving && (
        <Dialog
          heading={translateUi('editor:placementWorkflowPreview.leaveWithoutSaving')}
          onClose={() => {
            if (dialog.kind === 'leave') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
          }}
          actions={
            <s-button
              slot="primary-action"
              variant="primary"
              tone="critical"
              onClick={() => {
                if (dialog.kind !== 'leave') return;
                const id = dialog.id;
                void leavePage({
                  href: leaving,
                  saveBarId: productSaveBarId,
                  closeDialog: () => dispatchDialog({ type: 'dialog-closed', id }),
                  disarm: () => {
                    dirtyRef.current = false;
                  },
                });
              }}
            >
              {translateUi('editor:placementWorkflowPreview.leavePage')}
            </s-button>
          }
        >
          <s-paragraph>{translateUi('editor:placementWorkflowPreview.yourUnsavedChangesWillBeLost')}</s-paragraph>
        </Dialog>
      )}
      {methodDialog && placement && (
        <PlacementMethodManager
          key={methodDialog.id}
          methods={product.methods}
          loadCatalog={adapter.loadMethods}
          currency={adapter.currency}
          product={product}
          createMethod={adapter.createMethod}
          placement={placement}
          initialMethodId={methodDialog.initialMethodId}
          sessionId={methodDialog.id}
          targetRevision={methodDialog.targetRevision}
          onClose={() => dispatchDialog({ type: 'dialog-closed', id: methodDialog.id })}
          ownPrice={({ methodId, sizeId }) => hasOwnPrice(adapter.getBindings?.()[methodId], placement.id, sizeId)}
          methodPrice={(methodId) => adapter.methodPrice?.(methodId) ?? null}
          onApply={(change, choices, editedIds, editedCells, followed) => {
            if (
              writeBusyRef.current ||
              locked() ||
              dialog.kind !== 'method-manager' ||
              dialog.id !== methodDialog.id ||
              !placementDialogTargetMatches(
                dialog,
                latestDraft().current.product,
                { viewId: selectedViewId.current, placementId: editorSelectionRef.current.placementId },
                interactionTargetRevision.current,
              ) ||
              claimedMethodCommits.current.has(methodDialog.id)
            )
              return;
            claimedMethodCommits.current.add(methodDialog.id);
            endUndoStep();
            adapter.methodsApplied?.(placement.id, change, choices, editedIds, editedCells, followed);
            setProduct((current) => {
              const imported = importPlacementMethods(current, change.methodIds, choices, editedIds);
              return {
                ...imported,
                views: imported.views.map((item) =>
                  item.id === viewId
                    ? {
                        ...item,
                        placements: item.placements.map((area) =>
                          area.id === placement.id ? { ...area, ...change } : area,
                        ),
                      }
                    : item,
                ),
              };
            });
            setErrors({});
            setNotice(null);
            endUndoStep();
            dispatchDialog({ type: 'dialog-closed', id: methodDialog.id });
          }}
        />
      )}
      {copyingSetup && dialog.kind === 'copy-setup' && (
        <PlacementSetupCopyDialog
          source={copyingSetup}
          sourceLinks={dialog.links}
          ports={adapter.copyPorts}
          onClose={() => dispatchDialog({ type: 'dialog-closed', id: dialog.id })}
        />
      )}
      {copySource && copySourceData?.placement && (
        <Dialog
          heading={translateUi('editor:placementWorkflowPreview.copyPlacementToAnotherView')}
          onClose={() => {
            if (dialog.kind === 'copy-placement') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
          }}
          actions={
            <s-button
              slot="primary-action"
              variant="primary"
              disabled={
                !copyTarget ||
                !product.views.some((item) => item.id === copyTarget && item.id !== copySourceData.view.id)
              }
              onClick={() => {
                const base = prepareSelectionChange();
                const source = base && locateOutlineItem(base, copySource);
                const destination = base?.views.find((item) => item.id === copyTarget);
                if (!base || !source?.placement || !destination || destination.id === source.view.id) return;
                const id = uid();
                const next = copyPlacementToView(base, source.view.id, copySource.id, copyTarget, id);
                const target = next.views.find((item) => item.id === copyTarget);
                if (!target) return;
                setProduct(next);
                if (dialog.kind === 'copy-placement') dispatchDialog({ type: 'dialog-closed', id: dialog.id });
                setGeometryInput(null);
                setOutlineQuery('');
                select(target, id, true, false);
                exitSizePreview();
                setNotice({ kind: 'message', reason: 'placement-copied' });
                focusName();
              }}
            >
              {translateUi('editor:placementWorkflowPreview.copyPlacement')}
            </s-button>
          }
        >
          <s-stack gap="base">
            <s-select
              label={translateUi('editor:placementWorkflowPreview.destinationView')}
              value={copyTarget}
              onChange={(event) => {
                if (dialog.kind === 'copy-placement')
                  dispatchDialog({
                    type: 'copy-placement-target-changed',
                    id: dialog.id,
                    targetViewId: event.currentTarget.value,
                  });
              }}
            >
              {product.views
                .filter((item) => item.id !== copySourceData.view.id)
                .map((item) => (
                  <s-option key={item.id} value={item.id}>
                    {item.name}
                  </s-option>
                ))}
            </s-select>
            <s-paragraph>
              {translateUi(
                'editor:placementWorkflowPreview.copiesTheArtworkAreaSizesMethodsAndPricesAdjustTheAreaToFitTheDestinationImage',
              )}
            </s-paragraph>
          </s-stack>
        </Dialog>
      )}
      {addingView && (
        <PlacementViewImageDialog
          picker={photoPicker}
          images={pickerImages.filter((image) => !removedPhotos?.has(image.id))}
          product={product}
          view={view}
          nextTarget={nextPhotoTarget}
          dispatch={dispatchPhotoPicker}
          upload={adapter.upload}
          onUpload={recordPickerUpload}
          onConfirm={(continueAdding) => {
            if (variantImageTargets) assignVariantImage(continueAdding);
            else confirmViewImagePicker();
          }}
          onClose={closePhotoPicker}
        />
      )}
    </div>
  );
}
