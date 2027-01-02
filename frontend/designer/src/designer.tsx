import { ARTWORK_MAX_EDGE_PX, ARTWORK_MAX_MEGAPIXELS, ARTWORK_MAX_MIB, BUYER_CART_CAPACITY } from '@insignia/contracts';
import type { SupportedLanguage } from '@insignia/ui-localization/core';
import { selectedLanguagePreference } from '@insignia/ui-localization/core';
import { type CustomerWordingOverlay, customerMessage } from '@insignia/ui-localization/customer';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { ArtworkDialogBody } from './artwork-dialog';
import { cartLimitCause } from './cart-limit';
import { ColorPicker } from './color-picker';
import { type CommitFailure, commitFailureView } from './commit-failure';
import { FloatingSelect } from './compact-fields';
import type { ProductConfig } from './config';
import { LocaleProvider, useLocale } from './customer-locale';
import { CartDesigns } from './design-rows';
import {
  type CreateDesignerStateInput,
  canCommitDesign,
  createDesignerState,
  type DesignerEvent,
  type DesignerState,
  designerReducer,
  followProduct,
  hasDraftChanges,
  hasStartingQuantities,
  hasUnappliedDraft,
  isProductionChoicesValid,
  productDesignEditRequiresConfirmation,
  type UploadFailureReason,
} from './designer-state';
import { FileName, useArtworkName } from './file-name';
import { GarmentIllustration, swatchInk } from './garment-preview';
import { InlineArtwork, InlinePositionControls } from './inline-positioning';
import { itemCount } from './item-count';
import { CustomerLanguagePicker } from './language-picker';
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCloudUpload,
  IconFrame,
  IconShoppingCart,
  IconX,
} from './legacy-icons';
import { LiveMessage } from './live-message';
import type { Artwork, ColorId, Design, Position, PositionId, Print, ProductPageSelection, View } from './model';
import { createProductModel, isValidQuantity } from './model';
import { resolveOptionPresentation } from './option-presentation';
import {
  allowedCenters,
  isPrintAllowed,
  printSizeLabel,
  printWidthPercent,
  printWidthPercentForArtwork,
} from './position-geometry';
import { PositionPicker } from './position-picker';
import { blurryPlacements, printQualityAnnouncement, printQualityMessage } from './print-quality';
import { PrintQualityNote } from './print-quality-note';
import { printedSizeText, useChangedPrintedSize } from './printed-size';
import { QuantityEntry } from './quantity-entry';
import { quantityLayout } from './quantity-layout';
import {
  type DesignerQuoteReview,
  openDesignReview,
  pricedQuantity,
  quoteReviewBreakdown,
  reviewMoney,
} from './quote-review';
import { ReceivedArtwork, type SentArtworkPlace } from './received-artwork';
import { ReviewPanel } from './review-panel';
import { type CartReceipt, createDesignerRuntime, type DesignerPorts, designerIntentKey } from './runtime';
import { ThemeControl } from './theme';
import { useArtworkPreviews } from './use-artwork-previews';
import { useCustomerLanguage } from './use-customer-language';
import { usePhotoSizes } from './use-photo-sizes';
import { type ValidationIssue, ValidationSummary } from './validation-summary';

/** How long the cart may take to open by itself before the buyer is offered to open it. */
const CART_OPENING_MS = 4_000;

export type DesignerFailure = UploadFailureReason | CommitFailure['cause'];

export interface ClosedDesignerProps {
  completion: CartReceipt | null;
  hasDraft: boolean;
  editing: string | null;
  switchingDesign: string | null;
  onResume: () => void;
  onStartNew: () => void;
  onEdit: (design: Design) => void;
  onCancelSwitch: () => void;
  onConfirmSwitch: () => void;
}
export interface DesignerProps {
  /** Refresh an expired preview without changing production choices or reviewed prices. */
  onPreviewFailure?: (url: string) => void;
  /** The step on screen, also the first one. */
  onStep?: (step: number) => void;
  /** A file was refused, an upload, price or cart update failed, or the cart limit showed. Only its reason. The first function given stays. */
  onFailure?: (reason: DesignerFailure) => void;
  /** Whether the design on screen has a note about a low resolution. */
  onLowResolution?: (noted: boolean) => void;
  quoteReview?: DesignerQuoteReview;
  onCartCompletion?: (receipt: CartReceipt, automatic: boolean) => void;
  suspended?: boolean;
  /** Host Escape/close intent. The reducer decides whether to confirm or close. */
  requestCloseSignal?: number;
  /**
   * The host shows the Designer to the buyer; each new object applies once. Focus enters the Designer unless a
   * dialog already owns it: the visible skip link when opened by keyboard, the Designer itself when by pointer.
   */
  entryFocusSignal?: { keyboard: boolean };
  /**
   * The product page's selected variant and quantity when the Designer opens; each new object applies once. A fresh,
   * untouched design starts with them (#499).
   */
  productPageSelection?: ProductPageSelection | undefined;
  /** The host observed this design's cart line change outside the Designer; each new object applies once. */
  observedCartLine?: { design: Design };
  requiresCartReview?: boolean;
  onSelectQuoteGroup?: (id: string) => void;
  /** All designs of the cart this design was opened from; `onSelectQuoteGroup` opens another one. */
  cartDesigns?: Pick<DesignerQuoteReview, 'currentGroupId' | 'groups'> | undefined;
  config: ProductConfig;
  ports: DesignerPorts;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  initialPrints?: readonly Print[];
  initialDesign?: Design;
  initialBaseline?: Design;
  initialArtworks?: readonly Artwork[];
  /** An unfinished design from an earlier page load; it opens behind "Continue your design?" (#347). */
  resumeDraft?: Design;
  /** The buyer chose Start new over the offered design. */
  onDraftDiscarded?: () => void;
  /** An earlier unfinished design could not be restored and was discarded; the clean Designer says so. */
  draftUnavailable?: boolean;
  /** The product no longer offers all of the design opened from the cart: `initialDesign` is what is left. */
  productChanged?: boolean;
  /** The merchant's draft shown in the store: nothing can be ordered or kept, so closing never asks. */
  previewOnly?: boolean;
  /** Active Shopify page language; missing context falls back to browser language, then English. */
  locale?: string | undefined;
  /** Sparse merchant-authored customer wording for one exact locale. */
  wordingOverlay?: CustomerWordingOverlay | null;
  /** Called after a manual language choice is active; null follows the host locale. */
  onLanguagePreferenceChange?: (language: SupportedLanguage | null) => void;
  /** Post-order artwork page: once something was sent, its places replace the list of positions. */
  receivedArtwork?:
    | { places: readonly SentArtworkPlace[]; onOpenDesign: (place: SentArtworkPlace) => void }
    | undefined;
  /** Post-order artwork page: opens with the artwork window of this position. */
  openArtworkFor?: PositionId | undefined;
  /** App-owned context supplied only by the post-order artwork page. */
  previewContextLabel?: string;
  /** App-owned notice supplied by the merchant's draft preview, the post-order artwork page or the marketing site. */
  previewNotice?: string;
  allowUnload?: boolean;
  /** The host keeps the design, so neither closing nor leaving the page asks. */
  allowClose?: boolean;
  /** The colour a new design starts with, instead of the first one. */
  initialColor?: ColorId;
  /** The colour on screen, also the first one. */
  onColor?: (color: ColorId) => void;
  renderClosed?: (props: ClosedDesignerProps) => ComponentChildren;
  /** Keep the selected view behind an external host confirmation, inert and paused. */
  retainViewForConfirmation?: boolean;
  /** The Designer is its document's only content (the storefront srcdoc frame): mirror its language and title there. */
  ownsDocumentLanguage?: boolean;
}
/** The controls Tab visits inside `root`, in order. */
function tabStops(root: HTMLElement) {
  return [
    ...root.querySelectorAll<HTMLElement>(
      'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],summary,[tabindex]',
    ),
  ].filter(
    (target) =>
      target.tabIndex >= 0 &&
      !(target instanceof HTMLInputElement && target.type === 'radio' && !target.checked) &&
      target.getClientRects().length > 0 &&
      !target.closest('[hidden],[inert]'),
  );
}
/**
 * Tab from the last control wraps inside `root` instead of leaving it, and so does Shift+Tab from the first one or
 * from what is before it, such as a dialog's title.
 */
function wrapTab(event: KeyboardEvent, root: HTMLElement) {
  const targets = tabStops(root);
  const first = targets[0];
  const last = targets.at(-1);
  const active = document.activeElement;
  if (
    first &&
    last &&
    (!active ||
      !root.contains(active) ||
      (event.shiftKey
        ? active === first || active.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING
        : active === last))
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

function centerViewTab(tab: HTMLElement | null) {
  const row = tab?.parentElement;
  if (row) row.scrollLeft = tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
}

/** What the reducer may accept, derived from the host's current configuration. */
function designerRules(config: ProductConfig): DesignerState['rules'] {
  return {
    product: config,
    positions: config.positions,
    ...(config.productionOptions
      ? {
          productionOptions: config.productionOptions.map((option) => ({
            id: option.id,
            valueIds: option.values.map((value) => value.id),
          })),
        }
      : {}),
    colorIds: config.colors.map((entry) => entry.id),
    sizeIds: config.sizes.map((entry) => entry.id),
    availableSizes: Object.fromEntries(config.colors.map((entry) => [entry.id, entry.availableSizeIds])),
    ...(config.variantMatrix ? { variantMatrix: config.variantMatrix } : {}),
    maxQuantity: config.maxQuantity,
    deferablePositions: config.positions
      .filter((entry) => entry.artworkLater ?? config.artworkLater)
      .map((entry) => entry.id),
  };
}

export function Designer(props: DesignerProps) {
  const language = useCustomerLanguage({
    hostLocale: props.locale,
    wordingOverlay: props.wordingOverlay,
    onPreferenceChange: props.onLanguagePreferenceChange,
  });
  return (
    <LocaleProvider controller={language.controller}>
      <DesignerSession
        {...props}
        languagePreference={selectedLanguagePreference(language.state)}
        languageChangeFailed={language.state.status === 'failed'}
        onLanguagePreferenceSelect={language.selectPreference}
      />
    </LocaleProvider>
  );
}

interface DesignerSessionProps extends DesignerProps {
  languagePreference: SupportedLanguage | null;
  languageChangeFailed: boolean;
  onLanguagePreferenceSelect: (preference: SupportedLanguage | null) => void;
}

function DesignerSession({
  config: sourceConfig,
  ports,
  isOpen,
  onOpenChange,
  onCartCompletion,
  quoteReview: incomingQuoteReview,
  requiresCartReview,
  suspended = false,
  onSelectQuoteGroup,
  cartDesigns,
  onPreviewFailure,
  onStep,
  onLowResolution,
  onFailure,
  requestCloseSignal,
  entryFocusSignal,
  productPageSelection,
  observedCartLine,
  initialPrints = [],
  initialArtworks = [],
  initialDesign,
  initialBaseline,
  resumeDraft,
  onDraftDiscarded,
  draftUnavailable = false,
  productChanged = false,
  previewOnly = false,
  allowUnload = false,
  allowClose = false,
  initialColor,
  onColor,
  renderClosed,
  retainViewForConfirmation = false,
  ownsDocumentLanguage = false,
  receivedArtwork,
  openArtworkFor,
  previewContextLabel,
  previewNotice,
  languagePreference,
  languageChangeFailed,
  onLanguagePreferenceSelect,
}: DesignerSessionProps) {
  const { t, message, formatLocale, moneyLocale, lang, dir } = useLocale();
  const artworkName = useArtworkName();
  useLayoutEffect(() => {
    if (!ownsDocumentLanguage) return;
    document.documentElement.lang = lang;
    document.documentElement.dir = dir;
    document.title = t('customer:chrome.designerTitle', { productName: sourceConfig.productName });
  }, [ownsDocumentLanguage, lang, dir, t, sourceConfig.productName]);
  const config = useMemo(() => {
    const { methods, sizes, optionPresentation } = sourceConfig;
    const translated = methods.some((method) => method.translations);
    const genericColumn = optionPresentation?.columnOption.labelSource === 'generic-selection';
    // When photos group every option, the matrix has one synthetic column. Name it for
    // the real axis (e.g. Size) rather than asking buyers for a second “Selection”.
    if (!translated && !genericColumn) return sourceConfig;
    return {
      ...sourceConfig,
      ...(translated && {
        methods: methods.map((method) => {
          const text = method.translations?.[formatLocale] ?? method.translations?.[formatLocale.split('-')[0] ?? ''];
          return {
            ...method,
            label: text?.label ?? method.defaultLabel ?? method.label,
            description: text?.description ?? method.defaultDescription ?? method.description,
          };
        }),
      }),
      ...(genericColumn && {
        sizes: sizes.map((size) =>
          size.labelSource === 'generic-selection' ? { ...size, label: optionPresentation.rowOption.label } : size,
        ),
        optionPresentation: {
          ...optionPresentation,
          columnOption: { ...optionPresentation.columnOption, label: optionPresentation.rowOption.label },
        },
      }),
    };
  }, [sourceConfig, formatLocale]);
  const accordionExample = initialPrints.length > 0;
  const { colors, sizes, positions, views } = config;
  const optionPresentation = resolveOptionPresentation(config.optionPresentation);
  const { rowOption } = optionPresentation;
  const rowOptionLabel =
    rowOption.labelSource === 'generic-selection'
      ? t('customer:options.selectionFallback')
      : (config.optionPresentation?.rowOption.label ?? t('customer:options.genericLabel'));
  // A one-option product has only a generic row ("Selection"): its option is chosen per quantity. A product without
  // variants has nothing to choose at all.
  const hasRowChoice =
    colors.length > 1 || (colors[0]?.nameSource !== 'generic-selection' && colors[0]?.nameSource !== 'default-variant');
  const isNamedChoice = rowOption.display === 'named-choice' || colors.some((choice) => !choice.hex);
  const artworkOnly = previewOnly || config.artworkOnly === true;
  const stepNames = [t('customer:steps.artwork'), t('customer:steps.quantities'), t('customer:steps.review')];
  const quantitiesLayout = useMemo(() => quantityLayout(config), [config]);
  const firstPosition = positions[0];
  const firstColor = colors[0];
  const firstView = views[0];
  if (!firstPosition || !firstColor || !firstView) throw new Error('product-options-empty');
  // The configuration owns availability: each quote preparation refreshes it, so the rules are never kept from mount.
  const rules = useMemo(() => designerRules(sourceConfig), [sourceConfig]);
  const withRules = (state: DesignerState) => followProduct(state, rules);
  const [reduced, dispatch] = useReducer<DesignerState, DesignerEvent, CreateDesignerStateInput>(
    (state, event) => designerReducer(withRules(state), event),
    {
      rules,
      view: accordionExample ? firstPosition.view : firstView.id,
      color: initialColor ?? firstColor.id,
      prints: initialPrints,
      active: firstPosition.id,
      expanded: accordionExample ? firstPosition.id : null,
      artworks: initialArtworks,
      designerOpen: isOpen,
      ...(requiresCartReview ? { requiresCartReview: true } : {}),
      ...(initialDesign ? { initialDesign } : {}),
      ...(initialBaseline ? { initialBaseline } : {}),
      ...(resumeDraft ? { resumeDraft } : {}),
      ...(draftUnavailable ? { draftUnavailable } : {}),
      ...(productChanged ? { productChanged } : {}),
    },
    createDesignerState,
  );
  const workflow = useMemo(() => withRules(reduced), [reduced, rules]);
  const {
    step,
    view,
    color,
    prints,
    active,
    expanded: expandedPosition,
    artworks,
    positionUndo,
    quantities,
    colorRows,
    editing,
    attemptedStep,
    modal,
    recovery,
  } = workflow;
  const expanded = receivedArtwork ? null : expandedPosition;
  const model = useMemo(() => createProductModel(config, moneyLocale, color), [config, moneyLocale, color]);
  const {
    positionFor,
    methodFor,
    printPrice,
    unitPrice,
    totalPrice,
    money,
    imageFor,
    initialPrint,
    isSizeAvailable,
    isCombinationAvailable,
    canDeferArtwork,
  } = model;
  // The base price is the cheapest variant's (live-config.ts), so the per-item price is a "from" price when they differ.
  const variantPricesDiffer = new Set(Object.values(config.variantBasePrices ?? {})).size > 1;
  const lasting =
    recovery.kind === 'message' && (recovery.reason === 'draft-unavailable' || recovery.reason === 'product-changed');
  // T5-5: Add to cart showed refreshed terms instead of adding them.
  const reviewUpdated = step === 2 && workflow.commit.kind === 'idle' && !!workflow.commit.reviewUpdated;
  const quantityRowIds =
    quantitiesLayout.kind === 'compact' || quantitiesLayout.kind === 'single' ? colors.map((row) => row.id) : colorRows;
  const designerOpen = workflow.open;
  const modalKind = modal.kind === 'closed' ? null : modal.kind;
  const placementView = modal.kind === 'positions' ? modal.view : null;
  const colorMode = modal.kind === 'colors' ? modal.mode : 'choose';
  const uploading = workflow.upload.kind === 'reading';
  const uploadFileName = workflow.upload.kind === 'idle' ? undefined : workflow.upload.fileName;
  const retryFile = useRef<File | null>(null);
  const error =
    workflow.upload.kind === 'failed'
      ? uploadFailureMessage(workflow.upload.reason, workflow.upload.retryAfterSeconds)
      : '';
  useEffect(() => {
    if (workflow.upload.kind !== 'failed' || modal.kind !== 'artwork') return;
    // Recovery autofocus must yield to a newer keyboard or pointer focus choice.
    let focusMoved = false;
    const onFocus = () => {
      focusMoved = true;
    };
    document.addEventListener('focusin', onFocus);
    const frame = window.requestAnimationFrame(() => {
      document.removeEventListener('focusin', onFocus);
      if (!focusMoved) document.querySelector<HTMLButtonElement>('.upload-failure-actions button')?.focus();
    });
    return () => {
      document.removeEventListener('focusin', onFocus);
      window.cancelAnimationFrame(frame);
    };
  }, [workflow.upload.kind, modal.kind]);
  const notice =
    recovery.kind === 'none'
      ? ''
      : recovery.kind === 'removed-position'
        ? t('customer:artwork.placementMessage', {
            positionName: positionFor(recovery.print.id).name,
            message: t('customer:recovery.artworkRemoved'),
          })
        : recovery.kind === 'removed-color'
          ? t('customer:recovery.colorItemsRemoved', {
              colorName:
                recovery.colorNameSource === 'generic-selection'
                  ? t('customer:options.selectionFallback')
                  : recovery.colorName,
            })
          : recovery.reason === 'draft-unavailable'
            ? t('customer:recovery.draftUnavailable')
            : recovery.reason === 'product-changed'
              ? t('customer:recovery.productChanged')
              : t(`customer:recovery.${recovery.reason === 'artwork-restored' ? 'artworkRestored' : 'itemsRestored'}`);
  const blurry = blurryPlacements(prints, artworks, positionFor);
  const printedSizes = Object.fromEntries(
    prints.map((print) => [
      print.id,
      printedSizeText(
        positionFor(print.id),
        print.size,
        artworks.find((artwork) => artwork.id === print.artworkId),
        { t, formatLocale },
      ),
    ]),
  );
  const changedSize = useChangedPrintedSize(printedSizes, formatLocale);
  const removed = recovery.kind === 'removed-position' ? recovery.print : null;
  const removedColor =
    recovery.kind === 'removed-color'
      ? {
          id: recovery.color,
          index: recovery.index,
          quantities: recovery.quantities,
        }
      : null;
  // On a phone the notice stands on the footer, so that it never covers the price.
  const hasFooter = !artworkOnly && (prints.length > 0 || step > 0);
  const toast = notice && (
    <div className="toast">
      {lasting ? <IconAlertTriangle size={18} /> : <IconCheck size={18} />}
      {notice}
      {(removed || removedColor) && (
        <button
          type="button"
          onClick={() => {
            dispatch({ type: 'recovery-undone' });
            window.requestAnimationFrame(() => panelRef.current?.focus());
          }}
        >
          {t('customer:recovery.undo')}
        </button>
      )}
      <button
        type="button"
        aria-label={t('customer:recovery.dismissNotification')}
        onClick={() => dispatch({ type: 'recovery-dismissed' })}
      >
        <IconX size={16} />
      </button>
    </div>
  );
  const [focusPrint, setFocusPrint] = useState(
    () => !accordionExample && window.matchMedia('(max-width:780px)').matches,
  );
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const viewTabsRef = useRef<HTMLDivElement>(null);
  // The chosen side stays in sight, also when another control chooses it or the row gets narrower.
  useLayoutEffect(() => {
    const row = viewTabsRef.current;
    if (!row) return;
    const show = () => centerViewTab(row.querySelector<HTMLElement>('[aria-pressed="true"]'));
    show();
    let width = row.clientWidth;
    const observer = new ResizeObserver(() => {
      // Its first call reports the same width: the keyboard may have moved the row since.
      if (row.clientWidth === width) return;
      width = row.clientWidth;
      show();
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [view, isOpen]);
  const summaryRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const appRef = useRef<HTMLDivElement>(null);
  const skipLinkRef = useRef<HTMLAnchorElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const previousStep = useRef(step);
  const workflowRef = useRef(workflow);
  workflowRef.current = workflow;
  const runtime = useMemo(
    () =>
      createDesignerRuntime(
        ports,
        () => workflowRef.current,
        (event) => {
          dispatch(event);
          if (event.type === 'cart-commit-failed') onFailure?.(event.failure.cause);
          else if (event.type === 'upload-failed' || event.type === 'upload-rejected') onFailure?.(event.reason);
        },
        resumeDraft ? { resumeDraftId: resumeDraft.id } : undefined,
      ),
    [ports],
  );
  useEffect(() => onStep?.(step), [step]);
  // "Continue your design?" covers the saved design: its notes count once the buyer goes on with it.
  const lowResolution = blurry.length > 0 && modalKind !== 'resume-draft';
  useEffect(() => onLowResolution?.(lowResolution), [lowResolution]);
  useEffect(() => onColor?.(color), [color]);
  // The host saves the unfinished design shortly after it changes, not only at Review (#366).
  useEffect(() => {
    runtime.reportDraft();
  }, [workflow, runtime]);
  useLayoutEffect(() => {
    if (observedCartLine) dispatch({ type: 'cart-line-observed', design: observedCartLine.design });
  }, [observedCartLine]);
  // Once applied, the design counts as edited from the cart, which is another intent: its quote stays while the cart opens.
  const quoteReview =
    workflow.completion || incomingQuoteReview?.intentId === runtime.reviewIntentId ? incomingQuoteReview : undefined;
  const [, expirePresentation] = useState(0);
  // An expired displayed proposal keeps its total and Add: the cart port re-proposes on Add and
  // continues in the same click only for an unchanged material hash (owner decision, 10 Nov 2026).
  const quoteExpired = !!quoteReview && runtime.expired;
  useEffect(() => {
    if (!quoteReview?.expiresAt || quoteExpired) return;
    const timer = window.setTimeout(
      () => expirePresentation((n) => n + 1),
      Math.max(0, Date.parse(quoteReview.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [quoteReview?.expiresAt, quoteExpired]);
  // Returning to the tab re-proposes an expired quote once. No periodic timer: an idle Designer must
  // not spend the per-session proposal budget (128) while nobody is looking.
  useEffect(() => {
    if (!ports.review || !designerOpen || suspended) return;
    const visible = () => {
      if (document.visibilityState === 'visible') runtime.refreshExpired();
    };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [designerOpen, suspended, runtime, ports]);
  useLayoutEffect(() => {
    if (!requestCloseSignal) return;
    // A host close request (outer Escape, system back) follows the Escape rule:
    // an open nested dialog closes first.
    if (workflowRef.current.open && workflowRef.current.modal.kind !== 'closed') requestCloseModal();
    else requestReturnToProduct();
  }, [requestCloseSignal]);
  const answeredEntry = useRef<typeof entryFocusSignal>(undefined);
  useEffect(() => {
    // A reopened Designer is still closed when the signal arrives; it is answered once it has opened (#1115).
    if (!entryFocusSignal || entryFocusSignal === answeredEntry.current || !designerOpen) return;
    answeredEntry.current = entryFocusSignal;
    // Opening moves focus from the host's iframe element to a visible control inside the Designer. A dialog
    // that opened with it (resume prompt, close decision) has already chosen its own control.
    if (suspended || workflowRef.current.modal.kind !== 'closed') return;
    // A pointer open must not pop the skip link over the header; Tab from the Designer still reaches it first.
    (entryFocusSignal.keyboard ? skipLinkRef.current : appRef.current)?.focus({ preventScroll: true });
  }, [entryFocusSignal, designerOpen]);
  const hintedSelection = useRef<string | undefined>(undefined);
  const bareVariantId = (id: string) => id.replace(/^gid:\/\/shopify\/ProductVariant\//, '');
  const productPageVariantId = productPageSelection && bareVariantId(productPageSelection.variantId);
  const productPageCell = productPageVariantId
    ? config.variantMatrix?.find((cell) => bareVariantId(cell.variantId) === productPageVariantId)
    : undefined;
  useEffect(() => {
    // Only a new product-page choice: a colour picked in the Designer survives closing and reopening.
    if (!productPageSelection) return;
    const { variantId, quantity } = productPageSelection;
    const selection = `${variantId}:${quantity}`;
    if (selection === hintedSelection.current) return;
    hintedSelection.current = selection;
    if (productPageCell)
      dispatch({
        type: 'product-page-selection-hinted',
        color: productPageCell.rowId,
        size: productPageCell.columnId,
        quantity,
      });
  }, [productPageSelection]);
  const reviewIntent = designerIntentKey(workflow);
  const beforeQuantities = step === 0;
  const eagerReviewStarted = useRef(false);
  useLayoutEffect(() => {
    if (beforeQuantities || !designerOpen) eagerReviewStarted.current = false;
    if (!ports.review || !designerOpen || suspended || beforeQuantities || eagerReviewStarted.current)
      return () => runtime.cancelPreparation();
    // Use the existing real review port while quantities settle. Entering Review
    // reuses this request; editing/closing cancels only preparation, never a cart write.
    const timer = window.setTimeout(() => {
      if (eagerReviewStarted.current) return;
      const state = { ...workflowRef.current, step: 2 as const };
      if (!canCommitDesign(state)) return;
      // A multi-size matrix can involve many edits. Speculate once per visit,
      // rather than consuming a draft/proposal slot on every typing pause. The quantity from
      // the product page is no edit yet: the buyer's own quantity still gets its speculation.
      eagerReviewStarted.current = !hasStartingQuantities(state);
      void runtime.commit(true);
    }, 350);
    return () => {
      clearTimeout(timer);
      runtime.cancelPreparation();
    };
  }, [reviewIntent, beforeQuantities, designerOpen, suspended, runtime]);
  // Retire the old intent before starting an explicit review. A passive cleanup
  // here could otherwise abort the newer request after the layout phase.
  useLayoutEffect(() => {
    if (step === 2 && ports.review && designerOpen && !suspended) {
      eagerReviewStarted.current = true;
      void runtime.commit(true);
    }
  }, [step, reviewIntent, designerOpen, suspended, runtime]);

  const { failedArtworks, artworkFailed } = useArtworkPreviews({ workflow, positions, suspended, runtime, ports });

  function uploadFailureMessage(reason: UploadFailureReason, retryAfterSeconds?: number): string {
    switch (reason) {
      case 'file-too-large':
        return t('customer:artwork.uploadTooLarge', { maxSizeMb: ARTWORK_MAX_MIB });
      case 'unsupported-file-type':
        return t('customer:artwork.uploadUnsupportedType');
      case 'upload-failed':
        return t('customer:artwork.uploadFailed');
      case 'processing-failed':
        return t('customer:artwork.processingFailed');
      case 'processing-timeout':
        return t('customer:artwork.processingTimeout');
      case 'inspection-rejected':
        return t('customer:artwork.inspectionRejected');
      case 'dimensions-too-large':
        return t('customer:artwork.dimensionsTooLarge', {
          maxEdgePx: ARTWORK_MAX_EDGE_PX,
          maxMegapixels: ARTWORK_MAX_MEGAPIXELS,
        });
      case 'too-large-to-process':
        return t('customer:artwork.tooLargeToProcess');
      case 'artwork-expired':
        return t('customer:artwork.artworkExpired');
      // Whole minutes, rounded up; without Retry-After the one-hour window is the longest wait.
      case 'session-limited':
        return t('customer:artwork.sessionLimited', { count: Math.ceil((retryAfterSeconds ?? 3600) / 60) });
      // The owner's upload quota: name its wait when the server sent one (#337). An upload
      // counts for 24 hours, and a wait is capped at an hour on its way here (port-failure.ts), so from an hour on, or
      // without Retry-After, it names those 24 hours, the longest wait.
      case 'rate-limited':
        return retryAfterSeconds && retryAfterSeconds < 3600
          ? t('customer:artwork.uploadRateLimitedWait', { count: Math.ceil(retryAfterSeconds / 60) })
          : t('customer:artwork.uploadRateLimited');
      case 'read-failed':
        return t('customer:artwork.uploadReadFailed');
    }
  }

  function colorName(entry: ProductConfig['colors'][number] | undefined): string {
    if (!entry) return t('customer:options.genericLabel');
    // The single generic row of a one-option product is named by that option (e.g. "Color"), as in Quantities/Review.
    return entry.nameSource === 'generic-selection'
      ? (config.optionPresentation?.columnOption.label ?? t('customer:options.selectionFallback'))
      : entry.name;
  }
  function previewAlt(): string {
    const productName = config.productName;
    const viewName = views.find((entry) => entry.id === view)?.label ?? '';
    if (selectedColor?.nameSource === 'default-variant') return `${productName}, ${viewName}`;
    return t('customer:chrome.productViewAlt', {
      colorName: selectedColor ? colorName(selectedColor) : '',
      productName,
      viewName,
    });
  }
  useEffect(() => () => runtime.cancel(), [runtime]);
  useLayoutEffect(() => {
    if (workflowRef.current.open === isOpen) return;
    runtime.cancel();
    dispatch({ type: 'location-observed', designerOpen: isOpen });
  }, [isOpen, runtime]);
  const availableQuantityKeys = useMemo(
    () =>
      new Set(quantitiesLayout.cells.filter((cell) => cell.available).map((cell) => `${cell.rowId}:${cell.sizeId}`)),
    [quantitiesLayout],
  );
  const hasUnavailableQuantities = Object.entries(quantities).some(
    ([key, value]) => (value ?? 0) !== 0 && !availableQuantityKeys.has(key),
  );
  const maxQuantity = new Intl.NumberFormat(formatLocale).format(config.maxQuantity);
  const hasQuantityErrors =
    hasUnavailableQuantities ||
    Object.values(quantities).some((value) => !isValidQuantity(value ?? 0, config.maxQuantity));
  const qty = Object.values(quantities).reduce<number>(
    (sum, value) => sum + (isValidQuantity(value ?? 0, config.maxQuantity) ? (value ?? 0) : 0),
    0,
  );
  const [otherCartLines, setOtherCartLines] = useState(0);
  useEffect(() => {
    if (step !== 1 || !designerOpen || suspended || !ports.cart.otherLines) return;
    const reading = new AbortController();
    ports.cart
      .otherLines({ requestId: editing ?? '', signal: reading.signal })
      .then((lines) => {
        if (!reading.signal.aborted) setOtherCartLines(lines);
      })
      // Then only this design counts here; adding to the cart checks the whole cart again.
      .catch(() => {});
    return () => reading.abort();
  }, [step, designerOpen, suspended, editing, ports]);
  /** Every option with a quantity becomes one line in the cart. */
  const cartLines = otherCartLines + Object.values(quantities).filter((value) => (value ?? 0) > 0).length;
  const cartLinesOver = cartLines - BUYER_CART_CAPACITY.variants;
  const cartLimitText =
    step === 1 && cartLinesOver > 0
      ? `${message(cartLimitCause(config, quantities))} ${t('customer:quantities.clearFields', itemCount(cartLinesOver, formatLocale))}`
      : '';
  const cartLimitShown = !!cartLimitText;
  useEffect(() => {
    if (cartLimitShown) onFailure?.('capacity');
  }, [cartLimitShown]);
  function colorQuantity(id: ColorId): number {
    return sizes.reduce((sum, size) => {
      const value = quantities[`${id}:${size.id}`] ?? 0;
      return sum + (isValidQuantity(value, config.maxQuantity) ? value : 0);
    }, 0);
  }
  const unit = unitPrice(prints);
  const orderedColors = colorRows.filter((id) => colorQuantity(id) > 0);
  const positioningColors = [
    ...new Set(step === 0 || !orderedColors.length ? [color, ...orderedColors] : orderedColors),
  ];
  function imageAspectFor(position: Position, colorId = color): number | null {
    if (config.preview !== 'photo') return 1;
    const src = imageFor(colorId, position.view);
    const dimensions = src ? photoSizes[src] : undefined;
    return dimensions
      ? dimensions.width / dimensions.height
      : (config.colors.find((row) => row.id === colorId)?.imageAspects?.[position.view] ?? null);
  }
  const movementImageSources = useMemo(
    () => [
      ...new Set(
        [...new Set([color, ...colorRows])].flatMap((colorId) =>
          positions
            .filter((entry) => entry.movementArea)
            .flatMap((entry) => {
              const src = model.imageFor(colorId, entry.view);
              return src ? [src] : [];
            }),
        ),
      ),
    ],
    [model, positions, color, colorRows],
  );
  const { photoSizes, setPhotoSize } = usePhotoSizes(movementImageSources, onPreviewFailure);
  /** The photos of the chosen colours, the shown one first in step 0. Empty until the shape of each is known. */
  function chosenPhotos(position: Position) {
    const photos = positioningColors.flatMap((colorId) => {
      const imageAspectRatio = imageAspectFor(position, colorId);
      return imageAspectRatio === null
        ? []
        : [{ colorId, position: model.positionFor(position.id, colorId), imageAspectRatio }];
    });
    return photos.length === positioningColors.length ? photos : [];
  }
  function photosMessage(position: Position): string | undefined {
    const unavailable =
      config.preview === 'photo' &&
      positioningColors.some((id) => {
        const src = imageFor(id, position.view);
        return !src || photoSizes[src] === null;
      });
    if (unavailable) return t('customer:artwork.selectedPreviewFailed');
    return chosenPhotos(position).length ? undefined : t('customer:artwork.loadingPreviews');
  }
  function positionIsValid(print: Print): boolean {
    const position = positionFor(print.id);
    const art = artworks.find((entry) => entry.id === print.artworkId);
    if (!art) return true;
    if (failedArtworks.has(art.id)) return false;
    return !position.movementArea || isPrintAllowed(print, chosenPhotos(position), art.width / art.height);
  }
  /** Which chosen colour the artwork is outside of, or keeps it from moving. One colour alone needs no naming. */
  function positionNotice(print: Print): string | undefined {
    const position = positionFor(print.id);
    const art = artworks.find((entry) => entry.id === print.artworkId);
    const photos = chosenPhotos(position);
    if (!position.movementArea || !art || photos.length < 2) return undefined;
    const aspect = art.width / art.height;
    const nameOf = (photo: (typeof photos)[number]) => colorName(colors.find((entry) => entry.id === photo.colorId));
    const outside = photos.find((photo) => !isPrintAllowed(print, [photo], aspect));
    if (outside)
      return t('customer:validation.artworkOutsideAreaOfSelection', {
        positionName: position.name,
        rowName: nameOf(outside),
      });
    const other = photos.find((_, index) => !allowedCenters(photos.slice(0, index + 1), print.size, aspect));
    return other && t('customer:positioning.noCommonArea', { rowName: nameOf(other) });
  }
  const productionReady = isProductionChoicesValid(workflow);
  const ready =
    prints.length > 0 &&
    prints.every(
      (p) =>
        (artworks.some((a) => a.id === p.artworkId) || (canDeferArtwork(p.id) && p.artworkId === 'later')) &&
        positionIsValid(p),
    );
  const artworkIssues: ValidationIssue[] = prints
    .filter(
      (p) =>
        (!artworks.some((a) => a.id === p.artworkId) && !(canDeferArtwork(p.id) && p.artworkId === 'later')) ||
        !positionIsValid(p),
    )
    .map((p) => ({
      target: positionIsValid(p) ? `artwork-${p.id}` : `adjust-position-${p.id}`,
      position: p.id,
      message: positionIsValid(p)
        ? t('customer:validation.chooseArtworkForPosition', {
            positionName: positionFor(p.id).name,
          })
        : (photosMessage(positionFor(p.id)) ??
          positionNotice(p) ??
          t('customer:validation.adjustArtworkForPosition', {
            positionName: positionFor(p.id).name,
          })),
    }));
  const validationIssues: ValidationIssue[] =
    attemptedStep !== step
      ? []
      : [
          // With no placement there is no artwork issue to name, yet Review and Add to cart stay unavailable.
          ...(prints.length === 0
            ? [{ target: 'add-first-artwork', step: 0 as const, message: t('customer:validation.addArtwork') }]
            : []),
          ...artworkIssues,
          ...(step === 1
            ? quantityRowIds.flatMap((c) =>
                sizes
                  .filter((size) => !isValidQuantity(quantities[`${c}:${size.id}`] ?? 0, config.maxQuantity))
                  .map((size) => ({
                    target: `quantity-${c}-${size.id}`,
                    message:
                      firstColor.nameSource === 'default-variant'
                        ? t('customer:quantities.useWholeNumbers', { maxQuantity })
                        : t('customer:validation.quantityForSelection', {
                            rowName: colorName(colors.find((color) => color.id === c)),
                            sizeLabel: size.label,
                            maxQuantity,
                          }),
                  })),
              )
            : []),
        ];
  if (attemptedStep === 1 && step === 1 && !qty && !hasQuantityErrors) {
    const first = quantityRowIds.flatMap((c) =>
      sizes.filter((size) => isSizeAvailable(c, size.id)).map((size) => ({ c, size })),
    )[0];
    if (first)
      validationIssues.push({
        target: `quantity-${first.c}-${first.size.id}`,
        message: t('customer:validation.enterQuantity'),
      });
  }
  if (attemptedStep === 1 && step === 1 && hasUnavailableQuantities) {
    validationIssues.push({
      target: 'quantity-unavailable-selections',
      message: t('customer:validation.removeUnavailableSelections'),
    });
  }
  if (attemptedStep === 1 && step === 1)
    for (const option of config.productionOptions ?? [])
      if (!option.values.some((value) => value.id === workflow.productionChoices[option.id]))
        validationIssues.push({
          target: `production-${option.id}`,
          message: t('customer:artwork.chooseOption') + ': ' + option.label,
        });
  function showValidation() {
    dispatch({ type: 'validation-attempted', step });
    window.requestAnimationFrame(() => {
      summaryRef.current?.focus({ preventScroll: true });
      summaryRef.current?.scrollIntoView({ block: 'start' });
    });
  }
  function navigateIssue(issue: ValidationIssue) {
    if (issue.position) {
      selectPosition(issue.position);
      dispatch({ type: 'step-selected', step: 0 });
    } else if (issue.step !== undefined) dispatch({ type: 'step-selected', step: issue.step });
    window.requestAnimationFrame(() => {
      const target = document.getElementById(issue.target);
      (target?.closest('label') ?? target)?.scrollIntoView({ block: 'center' });
      target?.focus({ preventScroll: true });
    });
  }
  function openModal(value: Exclude<DesignerState['modal'], { kind: 'closed' }>) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dispatch({ type: 'modal-opened', modal: value });
  }
  function keepUploading() {
    dispatch({ type: 'upload-continue-requested' });
    window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.upload-cancel')?.focus());
  }
  function requestCloseModal() {
    const state = workflowRef.current;
    if (state.modal.kind === 'confirm-upload-cancel') {
      keepUploading();
      return;
    }
    if (state.modal.kind === 'artwork' && state.upload.kind === 'reading') {
      dispatch({ type: 'upload-close-requested' });
      return;
    }
    closeModal();
  }
  function confirmUploadCancellation() {
    const state = workflowRef.current;
    if (state.modal.kind !== 'confirm-upload-cancel') return;
    runtime.cancelUpload();
    if (state.modal.destination === 'customizer') returnToProduct();
    else closeModal();
  }
  function closeModal() {
    runtime.cancelUpload();
    dispatch({ type: 'modal-closed' });
    restoreFocus();
  }
  function restoreFocus() {
    window.requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus();
      else {
        const target =
          document.querySelector<HTMLElement>('.print-card.active .print-card-heading') ?? panelRef.current;
        target?.focus();
      }
    });
  }
  useEffect(() => {
    // What the buyer lost or has to check stays explained until dismissed; undo and restore confirmations expire.
    if (recovery.kind === 'none' || lasting) return;
    const token = recovery.token;
    const timer = window.setTimeout(() => {
      dispatch({ type: 'recovery-expired', token });
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [recovery]);
  useEffect(() => {
    panelRef.current?.scrollTo({ top: 0 });
    if (previousStep.current !== step && window.matchMedia('(max-width:780px)').matches)
      panelRef.current?.scrollIntoView({ block: 'start' });
    previousStep.current = step;
  }, [step]);
  useEffect(() => {
    const viewport = window.matchMedia('(max-width:780px)');
    const onChange = (event: MediaQueryListEvent) => setFocusPrint(event.matches);
    viewport.addEventListener('change', onChange);
    return () => viewport.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    if (modal.kind === 'closed' || !designerOpen) return;
    const dialog = document.querySelector<HTMLDialogElement>('dialog');
    dialog?.showModal();
    if (modal.kind === 'confirm-close' || modal.kind === 'confirm-upload-cancel' || modal.kind === 'resume-draft')
      dialog?.querySelector<HTMLButtonElement>('[data-keep-editing]')?.focus();
    // This window followed the press that added a position. Focus its title, which names the position, and ignore the
    // pointer for the length of a double press, so that a second press does nothing here (#1298).
    const keepFocus = (event: MouseEvent) => event.preventDefault();
    const acceptPointer = () => {
      dialog?.style.removeProperty('pointer-events');
      document.removeEventListener('mousedown', keepFocus);
    };
    let release: number | undefined;
    if (dialog && modal.kind === 'artwork' && !opener.current && workflowRef.current.upload.kind === 'idle') {
      const title = dialog.querySelector<HTMLElement>('#dialog-title');
      if (title) title.tabIndex = -1;
      title?.focus();
      dialog.style.pointerEvents = 'none';
      document.addEventListener('mousedown', keepFocus);
      release = window.setTimeout(acceptPointer, 500);
    }
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        requestCloseModal();
      }
      if (event.key === 'Tab' && dialog) wrapTab(event, dialog);
    };
    document.addEventListener('keydown', listener);
    return () => {
      window.clearTimeout(release);
      acceptPointer();
      document.removeEventListener('keydown', listener);
    };
  }, [modal, designerOpen]);
  useEffect(() => {
    // The host dialog cannot see keys pressed in this frame: Tab past the last control would leave
    // the dialog for the page behind it, so the Designer wraps focus itself.
    const root = appRef.current;
    if (!root || modal.kind !== 'closed' || !designerOpen || suspended || artworkOnly) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && !event.defaultPrevented) wrapTab(event, root);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modal, designerOpen, suspended, artworkOnly]);
  useEffect(() => {
    if (modal.kind !== 'closed' || !designerOpen || artworkOnly) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        workflowRef.current.open &&
        workflowRef.current.modal.kind === 'closed'
      ) {
        event.preventDefault();
        requestReturnToProduct();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modal, designerOpen, artworkOnly]);
  function selectPosition(id: PositionId) {
    dispatch({ type: 'position-selected', positionId: id });
    setFocusPrint(window.matchMedia('(max-width:780px)').matches);
  }
  const artworkOf = (id?: PositionId) => prints.find((print) => print.id === id)?.artworkId;
  function changeReceived(id: PositionId) {
    if (receivedArtwork?.places.some((place) => place.positionId === id && place.state === 'taken')) return;
    openModal({ kind: 'artwork', positionId: id });
    selectPosition(id);
  }
  useEffect(() => {
    if (!openArtworkFor) return;
    changeReceived(openArtworkFor);
    // Nothing here was pressed: closing the window goes to the panel.
    opener.current = null;
  }, []);
  function printSizeDisplayLabel(position: Position, sizeIndex: number): string {
    return printSizeLabel(position, sizeIndex, (dimension) =>
      t('customer:positioning.centimeters', { dimension: String(dimension) }),
    );
  }
  function sizePriceLabel(position: Position, print: Print, sizeIndex: number): string {
    if (artworkOnly) return '';
    if (!isCombinationAvailable(position.id, sizeIndex, print.method)) return t('customer:chrome.unavailable');
    const exact = printPrice({ ...print, size: sizeIndex });
    return exact === 0 ? t('customer:chrome.included') : `+${money(exact)}`;
  }
  function methodPriceLabel(position: Position, methodId: string): string {
    if (artworkOnly) return '';
    const prices = position.dimensions.flatMap((_, sizeIndex) =>
      isCombinationAvailable(position.id, sizeIndex, methodId)
        ? [
            printPrice({
              ...initialPrint(position.id),
              size: sizeIndex,
              method: methodId,
            }),
          ]
        : [],
    );
    if (!prices.length) return t('customer:chrome.unavailable');
    return Math.max(...prices) === 0
      ? t('customer:chrome.included')
      : t('customer:chrome.fromPrice', { price: money(Math.min(...prices)) });
  }
  function commitPosition(next: Print) {
    dispatch({
      type: 'position-committed',
      positionId: next.id,
      size: next.size,
      position: next.position,
    });
  }
  function undoPosition(id: PositionId) {
    dispatch({ type: 'position-undone', positionId: id });
  }
  function inlineConstraints(position: Position, art: Artwork) {
    const failed = failedArtworks.has(art.id);
    return {
      photos: failed ? [] : chosenPhotos(position),
      constraintMessage: failed ? t('customer:artwork.unavailable') : photosMessage(position),
    };
  }
  function addPosition(id: PositionId) {
    dispatch({ type: 'position-added', print: initialPrint(id) });
    selectPosition(id);
    // The pressed button is no place to return to: closing the artwork window goes to the new position's card.
    opener.current = null;
    dispatch({ type: 'modal-opened', modal: { kind: 'artwork', positionId: id } });
  }
  function requestPosition(viewId?: View) {
    const available = positions.filter(
      (position) => !prints.some((p) => p.id === position.id) && (!viewId || position.view === viewId),
    );
    if (available.length === 1 && available[0]) addPosition(available[0].id);
    else if (available.length) {
      openModal({ kind: 'positions', view: viewId ?? null });
    }
  }
  function removePrint(id: PositionId) {
    dispatch({ type: 'position-removed', positionId: id });
    window.requestAnimationFrame(() => {
      const next =
        panelRef.current?.querySelector<HTMLElement>('.print-card.active .print-card-heading, .empty-state button') ??
        panelRef.current;
      next?.focus();
    });
  }
  function applyArtwork(id: string, positionId: PositionId = active) {
    if (id === 'later' && !canDeferArtwork(positionId)) return;
    if (ports.artwork.apply && id !== 'later') {
      void runtime.apply(id, positionId, failedArtworks.has(id)).then(() => {
        if (workflowRef.current.open && workflowRef.current.modal.kind === 'closed') restoreFocus();
      });
      return;
    }
    dispatch({ type: 'artwork-applied', positionId, artworkId: id });
    closeModal();
  }
  async function upload(file: File) {
    const target = modal.kind === 'artwork' ? modal.positionId : active;
    retryFile.current = file;
    await runtime.upload(file, target);
    if (workflowRef.current.open && workflowRef.current.modal.kind === 'closed') restoreFocus();
  }
  function changeQuantity(c: ColorId, size: string, value: number) {
    if (!isSizeAvailable(c, size)) return;
    dispatch({ type: 'quantity-entered', color: c, size, value });
  }
  function goNext() {
    if (!ready || (step === 1 && (hasQuantityErrors || !qty || !productionReady))) {
      showValidation();
      return;
    }
    changeStep({ type: 'step-advanced' });
  }
  function changeStep(event: DesignerEvent) {
    // The footer buttons stay below the new step; move focus to the step, which says its name and lets Tab reach its
    // content first (#502). Only while focus is still on the control that was pressed, or lost because that control
    // went away: never take it from wherever the buyer moved it since.
    const pressed = document.activeElement;
    dispatch(event);
    window.requestAnimationFrame(() => {
      if (document.activeElement === pressed || document.activeElement === document.body)
        panelRef.current?.focus({ preventScroll: true });
    });
  }
  function addToCart() {
    if (artworkOnly) return;
    if (!ready || !qty || hasQuantityErrors || !productionReady) {
      showValidation();
      return;
    }
    if (workflow.modal.kind !== 'closed') return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void runtime.commit();
  }
  const sentCompletion = useRef<string | undefined>(undefined);
  const cartCompletion = workflow.completion?.authority === 'shopify' ? workflow.completion : null;
  // The host opens the cart by itself. When this page is still here after a while, the buyer can do it by hand.
  const [cartOverdue, setCartOverdue] = useState<string>();
  const cartOpening = !!cartCompletion && cartOverdue !== cartCompletion.requestId;
  useEffect(() => {
    if (!cartCompletion) return;
    const timer = setTimeout(() => setCartOverdue(cartCompletion.requestId), CART_OPENING_MS);
    return () => clearTimeout(timer);
  }, [cartCompletion]);
  // Only the reducer's matching applied receipt can close the host session.
  useLayoutEffect(() => {
    if (!workflow.completion) return;
    runtime.cancelUpload();
    if (workflow.completion.authority === 'shopify') {
      if (sentCompletion.current !== workflow.completion.requestId) {
        sentCompletion.current = workflow.completion.requestId;
        onCartCompletion?.(workflow.completion, true);
      }
    } else onOpenChange(false);
  }, [workflow.completion]);
  function newDesign() {
    runtime.startNewDesign();
    dispatch({ type: 'new-design-requested' });
    closeModal();
  }
  function requestReturnToProduct() {
    const event: DesignerEvent = { type: artworkOnly || allowClose ? 'product-return-requested' : 'close-requested' };
    const next = designerReducer(workflowRef.current, event);
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dispatch(event);
    if (!next.open) {
      runtime.cancel();
      onOpenChange(false);
    }
  }
  /**
   * ARTWORK_EXPIRED does not say which artwork expired. With a single uploaded artwork, or a single one whose file
   * is past its known expiry, open that placement's artwork dialog; otherwise return to the Design step.
   */
  function replaceExpiredArtwork() {
    const state = workflowRef.current;
    const uploaded = state.prints.filter((print) => print.artworkId !== null && print.artworkId !== 'later');
    const expired = uploaded.filter((print) => {
      const expiresAt = state.artworks.find((artwork) => artwork.id === print.artworkId)?.assetExpiresAt;
      return !!expiresAt && Date.parse(expiresAt) <= Date.now();
    });
    const target = expired.length === 1 ? expired[0] : uploaded.length === 1 ? uploaded[0] : undefined;
    dispatch({ type: 'step-selected', step: 0 });
    if (target) openModal({ kind: 'artwork', positionId: target.id });
  }
  function returnToProduct() {
    dispatch({ type: 'product-return-requested' });
    runtime.cancel();
    onOpenChange(false);
    window.requestAnimationFrame(() => document.getElementById('host-personalise')?.focus());
  }
  function openDesigner() {
    dispatch({ type: 'designer-reopened' });
    onOpenChange(true);
    window.requestAnimationFrame(() => panelRef.current?.focus());
  }
  function chooseColor(id: ColorId) {
    dispatch({ type: 'color-selected', color: id });
  }
  function requestProductDesignEdit(design: Design) {
    const needsConfirmation = productDesignEditRequiresConfirmation(workflow, design.id);
    dispatch({ type: 'product-design-edit-requested', design });
    if (!needsConfirmation) {
      onOpenChange(true);
      window.requestAnimationFrame(() => panelRef.current?.focus());
    }
  }
  function cancelProductDesignSwitch() {
    dispatch({ type: 'modal-closed' });
  }
  function confirmProductAction() {
    if (workflow.modal.kind !== 'switch-design') return;
    dispatch({ type: 'product-design-switch-confirmed' });
    onOpenChange(true);
    window.requestAnimationFrame(() => panelRef.current?.focus());
  }
  const unappliedDraft = hasUnappliedDraft(workflow);
  const footerBusy = workflow.commit.kind === 'pending' || (step === 2 && workflow.commit.kind === 'preparing');
  // The footer button is disabled while it works, which drops the focus of the buyer who pressed it, one frame later at
  // the earliest. A layout effect: a delayed one could still run for the previous state after the next press.
  const footerRef = useRef<HTMLButtonElement>(null);
  const footerPressed = useRef(false);
  useLayoutEffect(() => {
    if (footerBusy || !footerPressed.current) return;
    footerPressed.current = false;
    const focus = document.activeElement;
    if (focus !== document.body && focus !== footerRef.current) return;
    const target = footerRef.current?.disabled ? panelRef.current : footerRef.current;
    target?.focus({ preventScroll: true });
  }, [footerBusy]);
  // A failed review or Add to cart: its copy and the one action that helps come from its cause (#335, #337). A chosen
  // size that sold out since can only be changed: reviewing or adding the same selection again cannot succeed.
  const failureView =
    step === 2 && hasUnavailableQuantities && (!editing || unappliedDraft) && !footerBusy
      ? {
          message: customerMessage('customer:validation.removeUnavailableSelections'),
          detail: undefined,
          action: 'edit-quantities' as const,
          waiting: false,
        }
      : workflow.commit.kind === 'failed' && !(cartLimitText && workflow.commit.cause === 'capacity')
        ? commitFailureView(workflow.commit)
        : undefined;
  const quoteStatus =
    ports.review && (!editing || unappliedDraft) && (!runtime.priced || quoteReview?.totalMinor === undefined)
      ? failureView
        ? 'unavailable'
        : quoteExpired
          ? quoteReview?.totalMinor === undefined
            ? 'unavailable'
            : undefined
          : 'loading'
      : undefined;
  // The footer keeps the open design's own items and total, as on the earlier steps; the cart's total is a line below.
  const designReview = quoteReview && openDesignReview(quoteReview, qty);
  const quoteBreakdown = step === 2 && !quoteStatus ? quoteReviewBreakdown(designReview) : undefined;
  const printQuantity = quoteBreakdown && pricedQuantity(designReview, qty, prints.map(printPrice));
  const cartTotal =
    step === 2 &&
    !quoteStatus &&
    quoteReview &&
    designReview &&
    quoteReview.customizedQuantity > designReview.customizedQuantity
      ? quoteReview.totalMinor
      : undefined;
  // The add/update action Review offers; after a failed add, Retry repeats it.
  const addLabel = editing
    ? unappliedDraft
      ? t('customer:steps.updateCart')
      : t('customer:steps.done')
    : t('customer:steps.addToCart');
  const failureActions = {
    'retry-review': { label: t('customer:startup.retry'), run: () => void runtime.commit(true), cart: true },
    'retry-add': { label: addLabel, run: editing && !unappliedDraft ? returnToProduct : addToCart, cart: true },
    'edit-quantities': {
      label: t('customer:review.editQuantities'),
      run: () => changeStep({ type: 'step-selected', step: 1 }),
      cart: false,
    },
    'replace-artwork': { label: t('customer:recovery.replaceArtwork'), run: replaceExpiredArtwork, cart: false },
    'edit-design': {
      label: t('customer:recovery.editDesign'),
      run: () => changeStep({ type: 'step-selected', step: 0 }),
      cart: false,
    },
    close: { label: t('common:actions.close'), run: requestReturnToProduct, cart: false },
  } as const;
  // On Review, a failure's primary action comes only from its view (#337).
  const failureAction = step === 2 && failureView ? failureActions[failureView.action] : undefined;
  // Artwork sent after ordering is with the store already.
  const dirtyDraft = !artworkOnly && hasDraftChanges(workflow);
  useEffect(() => {
    if ((!dirtyDraft && !uploading) || allowUnload || allowClose || previewOnly) return;
    const handle = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handle);
    return () => window.removeEventListener('beforeunload', handle);
  }, [dirtyDraft, uploading, allowUnload, allowClose, previewOnly]);
  const focused =
    step === 0 && expanded
      ? prints.find(
          (p) =>
            p.id === expanded && p.artworkId !== null && p.artworkId !== 'later' && positionFor(p.id).view === view,
        )
      : undefined;
  const focusPolicy = focused ? positionFor(focused.id) : undefined;
  const focusStyle =
    focusPrint && focusPolicy && !focusPolicy.movementArea
      ? {
          transform: 'scale(1.4)',
          transformOrigin: `${focusPolicy.x}% ${focusPolicy.y}%`,
        }
      : undefined;
  const visibleColors = [...colors.slice(0, 5)];
  const selectedColor = colors.find((c) => c.id === color);
  if (selectedColor && !visibleColors.some((c) => c.id === color))
    visibleColors.splice(visibleColors.length - 1, 1, selectedColor);
  const pickerColors = colorMode === 'add' ? colors.filter((c) => !colorRows.includes(c.id)) : colors;
  const artworkTarget = modal.kind === 'artwork' ? modal.positionId : active;
  const dialogClassName = [
    'dialog',
    modalKind === 'positions' && 'position-dialog',
    modalKind === 'artwork' && 'artwork-dialog',
    (modalKind === 'confirm-close' || modalKind === 'confirm-upload-cancel' || modalKind === 'resume-draft') &&
      'close-dialog',
    modalKind === 'colors' && 'color-dialog',
    modalKind === 'colors' && pickerColors.length > 12 && 'many-colors',
  ]
    .filter(Boolean)
    .join(' ');
  let closedView: ComponentChildren = null;
  if (!designerOpen) {
    const hostModal = workflow.modal;
    const target = hostModal.kind === 'switch-design' ? hostModal.design : undefined;
    closedView =
      renderClosed?.({
        completion: workflow.completion,
        hasDraft: dirtyDraft,
        editing,
        switchingDesign: target?.id ?? null,
        onResume: openDesigner,
        onStartNew: () => {
          newDesign();
          openDesigner();
        },
        onEdit: requestProductDesignEdit,
        onCancelSwitch: cancelProductDesignSwitch,
        onConfirmSwitch: confirmProductAction,
      }) ?? null;
    if (!retainViewForConfirmation) return closedView;
  }

  const visiblePrints = prints.filter((print) => positionFor(print.id).view === view);
  return (
    <>
      <div
        ref={appRef}
        tabIndex={-1}
        inert={!designerOpen}
        className={`app ${artworkOnly ? 'admin-preview' : ''} ${previewExpanded && focusPolicy?.movementArea ? 'preview-expanded' : ''}`}
        style={suspended ? { display: 'none' } : undefined}
        data-step={step}
        lang={lang}
        dir={dir}
      >
        {/* biome-ignore lint/a11y/useValidAnchor: Keep the skip link semantics. Its handler focuses the fragment target safely in srcdoc. */}
        <a
          ref={skipLinkRef}
          className="skip-link"
          href="#design-controls"
          onClick={(event) => {
            // A srcdoc frame resolves fragments against the host page URL, so a
            // default fragment navigation would replace this document.
            event.preventDefault();
            panelRef.current?.focus();
          }}
        >
          {t('customer:chrome.skipToDesignControls')}
        </a>
        <header className="app-header">
          <div className="header-product">
            {artworkOnly && previewContextLabel && <p className="admin-preview-context">{previewContextLabel}</p>}
            <h1 title={config.productName}>{config.productName}</h1>
            {previewNotice && (
              <p className="admin-preview-omitted" role="status">
                {previewNotice}
              </p>
            )}
          </div>
          {!artworkOnly && (
            <nav className="steps" aria-label={t('customer:steps.designSteps')}>
              {stepNames.map((label, i) => (
                <button
                  type="button"
                  key={i}
                  aria-current={step === i ? 'step' : undefined}
                  disabled={
                    workflow.commit.kind === 'pending' ||
                    !!cartCompletion ||
                    (i > step &&
                      // Existing quantities must remain reachable to remove a row
                      // whose image can no longer support the shared position.
                      (i === 1 ? !ready && !qty : !ready || !qty || hasQuantityErrors || !productionReady))
                  }
                  onClick={() => {
                    dispatch({ type: 'step-selected', step: i as 0 | 1 | 2 });
                  }}
                >
                  <span className="step-number" aria-hidden="true">
                    {step > i ? <IconCheck size={14} /> : <span className="step-count">{i + 1}</span>}
                  </span>
                  <span className="step-label">{label}</span>
                </button>
              ))}
            </nav>
          )}
          <div className="header-actions">
            {!artworkOnly && (
              <CustomerLanguagePicker
                preference={languagePreference}
                failure={languageChangeFailed}
                onPreferenceChange={onLanguagePreferenceSelect}
              />
            )}
            {!artworkOnly && <ThemeControl />}
            <button
              type="button"
              className="icon-button"
              aria-label={previewOnly ? t('customer:chrome.closeArtworkPreview') : t('customer:chrome.closeCustomizer')}
              onClick={requestReturnToProduct}
            >
              <IconX size={22} />
            </button>
          </div>
        </header>
        <main className="workspace">
          <section
            className="preview-panel"
            aria-label={t('customer:chrome.productPreview')}
            inert={workflow.commit.kind === 'pending' || !!cartCompletion}
          >
            <div className="preview-toolbar">
              {views.length > 1 && (
                // biome-ignore lint/a11y/useSemanticElements: A fieldset scrolls an inner box, which hides the shadow at its edges.
                <div role="group" className="view-tabs" aria-label={t('customer:chrome.productView')} ref={viewTabsRef}>
                  {views.map((v) => (
                    <button
                      type="button"
                      key={v.id}
                      title={v.label}
                      aria-pressed={view === v.id}
                      onFocus={(event) => {
                        // Only for the keyboard: a row that moves under a finger or mouse loses the tap.
                        if (event.currentTarget.matches(':focus-visible')) centerViewTab(event.currentTarget);
                      }}
                      onClick={() => {
                        dispatch({ type: 'view-selected', view: v.id });
                        setFocusPrint(false);
                      }}
                    >
                      <span>{v.label}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="preview-options">
                {focused && (
                  <button
                    type="button"
                    className={`preview-toggle ${focusPolicy?.movementArea ? 'inline-preview-toggle' : ''}`}
                    aria-label={
                      focusPolicy?.movementArea
                        ? previewExpanded
                          ? t('customer:chrome.reducePreview')
                          : t('customer:chrome.enlargePreview')
                        : focusPrint
                          ? t('customer:chrome.showFullProduct')
                          : t('customer:chrome.focusOnArtwork')
                    }
                    title={
                      focusPolicy?.movementArea
                        ? previewExpanded
                          ? t('customer:chrome.reducePreview')
                          : t('customer:chrome.enlargePreview')
                        : focusPrint
                          ? t('customer:chrome.showFullProduct')
                          : t('customer:chrome.focusOnArtwork')
                    }
                    aria-pressed={focusPolicy?.movementArea ? previewExpanded : focusPrint}
                    onClick={() =>
                      focusPolicy?.movementArea ? setPreviewExpanded(!previewExpanded) : setFocusPrint(!focusPrint)
                    }
                  >
                    <IconFrame size={18} />
                    <span>
                      {focusPolicy?.movementArea
                        ? previewExpanded
                          ? t('customer:chrome.reducePreview')
                          : t('customer:chrome.enlargePreview')
                        : focusPrint
                          ? t('customer:chrome.fullProduct')
                          : t('customer:chrome.focusArtwork')}
                    </span>
                  </button>
                )}
                {step === 0 && colors.length > 1 && (
                  <button
                    type="button"
                    className={`mobile-color-trigger${isNamedChoice ? ' named-choice-trigger' : ''}`}
                    aria-label={t('customer:options.mobileOptionSummary', {
                      optionLabel: rowOptionLabel,
                      optionValue: selectedColor ? colorName(selectedColor) : '',
                      count: colors.length,
                    })}
                    title={t('customer:options.mobileOptionTitle', {
                      optionLabel: rowOptionLabel,
                      optionValue: selectedColor ? colorName(selectedColor) : '',
                    })}
                    aria-haspopup="dialog"
                    onClick={() => {
                      openModal({ kind: 'colors', mode: 'choose' });
                    }}
                  >
                    {isNamedChoice ? (
                      <span className="mobile-option-name">{selectedColor ? colorName(selectedColor) : ''}</span>
                    ) : (
                      <span className="color-dot" style={{ background: selectedColor?.hex }} />
                    )}
                    <IconChevronDown size={16} />
                  </button>
                )}
              </div>
            </div>
            <div className="garment-stage">
              <div className="garment-image-wrap" style={focusStyle}>
                {config.preview === 'photo' &&
                imageFor(color, view) &&
                photoSizes[imageFor(color, view) ?? ''] !== null ? (
                  <img
                    className="garment-photo"
                    src={imageFor(color, view)}
                    width={1200}
                    height={1200}
                    alt={previewAlt()}
                    onError={() => {
                      const src = imageFor(color, view);
                      if (src) {
                        setPhotoSize(src, null);
                        onPreviewFailure?.(src);
                      }
                    }}
                    onLoad={(event) => {
                      const image = event.currentTarget;
                      const src = imageFor(color, view);
                      if (src && image.naturalWidth && image.naturalHeight)
                        setPhotoSize(src, { width: image.naturalWidth, height: image.naturalHeight });
                    }}
                  />
                ) : config.preview === 'photo' && imageFor(color, view) ? (
                  <div className="empty-state" role="status">
                    {t('customer:artwork.selectedPreviewFailed')}
                  </div>
                ) : (
                  <GarmentIllustration
                    className="garment-photo"
                    garment={config.preview === 'illustration' ? config.garment : undefined}
                    color={isNamedChoice ? '#fafafa' : (selectedColor?.hex ?? '#fafafa')}
                    view={views.find((entry) => entry.id === view)?.illustration ?? 'front'}
                    label={previewAlt()}
                  />
                )}
                {(config.preview === 'photo' &&
                imageFor(color, view) &&
                photoSizes[imageFor(color, view) ?? ''] === null
                  ? []
                  : visiblePrints
                ).map((p) => {
                  const pos = positionFor(p.id);
                  const art = artworks.find((a) => a.id === p.artworkId);
                  const imageAspect = imageAspectFor(pos) ?? 1;
                  const width = art
                    ? printWidthPercentForArtwork(pos, p.size, art.width / art.height, imageAspect)
                    : printWidthPercent(pos, p.size);
                  const contentWidth = Math.min(1, imageAspect);
                  const contentHeight = Math.min(1, 1 / imageAspect);
                  if (pos.movementArea && art) {
                    return (
                      <InlineArtwork
                        key={`${p.id}:${art.id}`}
                        position={pos}
                        print={p}
                        artwork={art}
                        imageAspectRatio={imageAspect}
                        {...inlineConstraints(pos, art)}
                        selected={step === 0 && expanded === p.id}
                        onSelect={() => {
                          if (receivedArtwork) return changeReceived(p.id);
                          selectPosition(p.id);
                          dispatch({ type: 'step-selected', step: 0 });
                        }}
                        onChange={commitPosition}
                        onArtworkError={() => artworkFailed(art.id)}
                      />
                    );
                  }
                  return (
                    <button
                      type="button"
                      key={p.id}
                      className={`print-overlay ${!art || p.artworkId === 'later' ? 'empty-print-target' : ''} ${step === 0 && expanded === p.id ? 'selected' : ''} ${step === 0 && expanded === p.id ? 'guides' : ''}`}
                      style={{
                        left: `${(100 - contentWidth * 100) / 2 + pos.x * contentWidth}%`,
                        top: `${(100 - contentHeight * 100) / 2 + pos.y * contentHeight}%`,
                        width: art ? `${width * contentWidth}%` : undefined,
                      }}
                      onClick={() => {
                        if (receivedArtwork) return changeReceived(p.id);
                        selectPosition(p.id);
                        dispatch({ type: 'step-selected', step: 0 });
                        if (!art) openModal({ kind: 'artwork', positionId: p.id });
                      }}
                      aria-label={t(
                        art ? 'customer:artwork.editPositionArtwork' : 'customer:artwork.addPositionArtwork',
                        {
                          positionName: pos.name,
                        },
                      )}
                    >
                      {art ? (
                        <img src={art.url} alt={artworkName(art.name)} />
                      ) : (
                        <span className="placeholder-print" aria-hidden="true">
                          +
                        </span>
                      )}
                    </button>
                  );
                })}
                {step === 0 &&
                  prints.length > 0 &&
                  visiblePrints.length === 0 &&
                  positions.some((position) => position.view === view && !prints.some((p) => p.id === position.id)) && (
                    <button type="button" className="empty-hotspot" onClick={() => requestPosition(view)}>
                      <span aria-hidden="true">+</span>
                      {t('customer:artwork.addArtwork')}
                    </button>
                  )}
              </div>
            </div>
            {step === 0 && hasRowChoice && (
              <div className="color-section">
                <div className="color-label">
                  {rowOptionLabel} <strong>{colorName(colors.find((c) => c.id === color))}</strong>
                </div>
                <div className={`swatches${isNamedChoice ? ' named-choice-swatches' : ''}`}>
                  {colors.length > 1 &&
                    visibleColors.map((c) => (
                      <button
                        type="button"
                        key={c.id}
                        aria-label={t('customer:options.chooseOption', {
                          optionName: colorName(c),
                        })}
                        aria-pressed={color === c.id}
                        className={
                          isNamedChoice
                            ? `named-choice-inline-option${color === c.id ? ' chosen' : ''}`
                            : color === c.id
                              ? 'chosen'
                              : ''
                        }
                        onClick={() => chooseColor(c.id)}
                      >
                        {isNamedChoice ? (
                          <>
                            <span className="named-choice-inline-label">{colorName(c)}</span>
                            {color === c.id && <IconCheck size={14} aria-hidden="true" />}
                          </>
                        ) : (
                          <>
                            <span style={{ background: c.hex }} />
                            {color === c.id && (
                              <IconCheck
                                size={14}
                                style={{
                                  color: swatchInk(c.hex ?? '#ffffff'),
                                }}
                                aria-hidden="true"
                              />
                            )}
                          </>
                        )}
                      </button>
                    ))}
                  {colors.length > visibleColors.length && (
                    <button
                      type="button"
                      className="more-colors"
                      // The name starts with the visible "+n" (label in name), then says what it opens.
                      aria-label={`+${colors.length - visibleColors.length}, ${t('customer:options.allOptions', {
                        count: colors.length,
                      })}`}
                      onClick={() => {
                        openModal({ kind: 'colors', mode: 'choose' });
                      }}
                    >
                      +{colors.length - visibleColors.length}
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>
          <section className="control-panel" aria-label={t('customer:chrome.designControls')}>
            {/* Named after its step, so moving focus here says where the buyer is. */}
            <section
              className="panel-content"
              inert={workflow.commit.kind === 'pending' || !!cartCompletion}
              ref={panelRef}
              id="design-controls"
              tabIndex={-1}
              aria-label={
                receivedArtwork?.places.every((place) => place.state !== 'missing')
                  ? t('customer:postOrder.receivedTitle')
                  : stepNames[step]
              }
            >
              <ValidationSummary issues={validationIssues} summaryRef={summaryRef} onNavigate={navigateIssue} />
              {step === 0 && (
                <>
                  {!artworkOnly && !suspended && cartDesigns && onSelectQuoteGroup && (
                    <CartDesigns designs={cartDesigns} onSelect={onSelectQuoteGroup} />
                  )}
                  {!artworkOnly && productPageCell?.available === false && productPageCell.rowId === color && (
                    <p className="quantity-no-results" role="status">
                      {quantitiesLayout.cells.some((cell) => cell.available)
                        ? t('customer:quantities.unavailableForSelection')
                        : t('customer:quantities.noOptionsAvailable')}
                    </p>
                  )}
                  {prints.length === 0 && (
                    <div className="empty-state">
                      <h2>{t('customer:artwork.emptyTitle')}</h2>
                      <p>{t('customer:artwork.emptyDescription')}</p>
                      <button
                        type="button"
                        id="add-first-artwork"
                        className="primary-button"
                        onClick={() => requestPosition()}
                      >
                        {t('customer:artwork.addArtwork')}
                      </button>
                    </div>
                  )}
                  <div className="print-list">
                    {receivedArtwork && (
                      <ReceivedArtwork
                        places={receivedArtwork.places.map((place) => ({
                          ...place,
                          // The open design keeps its own previews fresh.
                          url: artworks.find((art) => art.id === artworkOf(place.positionId))?.url ?? place.url,
                        }))}
                        onChange={(place) =>
                          place.positionId ? changeReceived(place.positionId) : receivedArtwork.onOpenDesign(place)
                        }
                      />
                    )}
                    {(receivedArtwork ? [] : prints).map((p) => {
                      const pos = positionFor(p.id);
                      const art = artworks.find((a) => a.id === p.artworkId);
                      const isExpanded = expanded === p.id;
                      return (
                        <article
                          className={`print-card ${isExpanded ? 'active' : ''} ${validationIssues.some((issue) => issue.position === p.id) ? 'has-error' : ''}`}
                          key={p.id}
                        >
                          <h2 className="print-card-title">
                            <button
                              id={`print-heading-${p.id}`}
                              type="button"
                              className="print-card-heading"
                              aria-expanded={isExpanded}
                              aria-controls={`print-panel-${p.id}`}
                              onClick={() =>
                                isExpanded
                                  ? dispatch({
                                      type: 'position-expanded',
                                      positionId: null,
                                    })
                                  : selectPosition(p.id)
                              }
                            >
                              <span>
                                <strong>{pos.name}</strong>
                                {!isExpanded && (
                                  <small>
                                    {art ? (
                                      <FileName name={art.name} />
                                    ) : p.artworkId === 'later' ? (
                                      t('customer:artwork.artworkToFollow')
                                    ) : (
                                      t('customer:artwork.artworkNeeded')
                                    )}
                                  </small>
                                )}
                              </span>
                              {!artworkOnly && (
                                <span className="print-card-price">
                                  {printPrice(p) ? `+${money(printPrice(p))}` : t('customer:chrome.included')}
                                </span>
                              )}
                              <span className="chevron">
                                {isExpanded ? <IconChevronUp size={20} /> : <IconChevronDown size={20} />}
                              </span>
                            </button>
                          </h2>
                          <PrintPanel
                            expanded={isExpanded}
                            id={`print-panel-${p.id}`}
                            labelledBy={`print-heading-${p.id}`}
                          >
                            <button
                              type="button"
                              id={`artwork-${p.id}`}
                              aria-invalid={validationIssues.some((issue) => issue.position === p.id) || undefined}
                              aria-describedby={
                                validationIssues.some((issue) => issue.position === p.id)
                                  ? `artwork-error-${p.id}`
                                  : undefined
                              }
                              className={`artwork-choice ${!art ? 'needs-artwork' : ''}`}
                              onClick={() => openModal({ kind: 'artwork', positionId: p.id })}
                            >
                              <span className="artwork-thumb">
                                {art ? (
                                  <img src={art.url} alt="" width={56} height={56} />
                                ) : (
                                  <IconCloudUpload size={24} />
                                )}
                              </span>
                              <span>
                                <strong>
                                  {art ? (
                                    <FileName name={art.name} />
                                  ) : p.artworkId === 'later' ? (
                                    t('customer:artwork.artworkToFollow')
                                  ) : (
                                    t('customer:artwork.chooseArtwork')
                                  )}
                                </strong>
                              </span>
                              {/* Empty: "Choose artwork" already says the action, so the trailing "Choose" is
                                decoration. A merchant wording whose heading lacks the action word keeps it in the
                                name (label in name). */}
                              <span
                                className="text-action"
                                aria-hidden={
                                  !art &&
                                  p.artworkId !== 'later' &&
                                  t('customer:artwork.chooseArtwork')
                                    .toLocaleLowerCase(formatLocale)
                                    .includes(t('customer:artwork.choose').toLocaleLowerCase(formatLocale).trim())
                                    ? true
                                    : undefined
                                }
                              >
                                {art ? t('customer:artwork.change') : t('customer:artwork.choose')}
                              </span>
                            </button>
                            {validationIssues.some((issue) => issue.position === p.id) && (
                              <p className="field-error" id={`artwork-error-${p.id}`}>
                                {positionIsValid(p)
                                  ? t('customer:validation.chooseArtworkForPosition', {
                                      positionName: pos.name,
                                    })
                                  : (photosMessage(pos) ??
                                    positionNotice(p) ??
                                    t('customer:artwork.adjustArtworkInstructions'))}
                              </p>
                            )}
                            {pos.movementArea && art ? (
                              <InlinePositionControls
                                config={artworkOnly ? { ...config, artworkOnly: true } : config}
                                position={pos}
                                print={p}
                                artwork={art}
                                imageAspectRatio={imageAspectFor(pos) ?? 1}
                                {...inlineConstraints(pos, art)}
                                notice={
                                  validationIssues.some((issue) => issue.position === p.id)
                                    ? undefined
                                    : positionNotice(p)
                                }
                                priceForSize={(sizeIndex) =>
                                  isCombinationAvailable(pos.id, sizeIndex, p.method)
                                    ? printPrice({ ...p, size: sizeIndex })
                                    : null
                                }
                                onChange={commitPosition}
                                canUndo={positionUndo[p.id] !== undefined}
                                onUndo={() => undoPosition(p.id)}
                              />
                            ) : pos.dimensions.length === 1 ? (
                              <div className="fixed-detail">
                                <span>
                                  {pos.sizeLabels ? t('customer:artwork.decorationSize') : t('customer:artwork.width')}
                                </span>
                                <strong>
                                  {printSizeDisplayLabel(pos, 0)}
                                  {printedSizes[p.id] && (
                                    <>
                                      {' · '}
                                      <span className="printed-size">{printedSizes[p.id]}</span>
                                    </>
                                  )}
                                </strong>
                              </div>
                            ) : pos.dimensions.length > 6 ? (
                              <>
                                <FloatingSelect
                                  className="width-select"
                                  label={
                                    pos.sizeLabels ? t('customer:artwork.decorationSize') : t('customer:artwork.width')
                                  }
                                  value={p.size}
                                  name={`width-${p.id}`}
                                  onChange={(value) =>
                                    dispatch({
                                      type: 'print-size-selected',
                                      positionId: p.id,
                                      size: Number(value),
                                    })
                                  }
                                >
                                  {pos.dimensions.map((cm, i) => (
                                    <option
                                      key={pos.sizeBounds ? i : cm}
                                      value={i}
                                      disabled={
                                        !isCombinationAvailable(pos.id, i, p.method) ||
                                        (!!art && failedArtworks.has(art.id))
                                      }
                                    >
                                      {printSizeDisplayLabel(pos, i)}
                                      {(() => {
                                        const label = sizePriceLabel(pos, p, i);
                                        return label ? ` (${label})` : '';
                                      })()}
                                    </option>
                                  ))}
                                </FloatingSelect>
                                {printedSizes[p.id] && <p className="printed-size-note">{printedSizes[p.id]}</p>}
                              </>
                            ) : (
                              <fieldset className="width-options">
                                <legend>
                                  {pos.sizeLabels ? t('customer:artwork.decorationSize') : t('customer:artwork.width')}
                                  {printedSizes[p.id] && <span className="printed-size">{printedSizes[p.id]}</span>}
                                </legend>
                                <div
                                  className="size-options"
                                  style={{
                                    gridTemplateColumns: `repeat(${pos.dimensions.length === 4 ? 2 : Math.min(3, pos.dimensions.length)},minmax(0,1fr))`,
                                  }}
                                >
                                  {pos.dimensions.map((cm, i) => (
                                    <button
                                      type="button"
                                      key={pos.sizeBounds ? i : cm}
                                      aria-pressed={p.size === i}
                                      disabled={
                                        !isCombinationAvailable(pos.id, i, p.method) ||
                                        (!!art && failedArtworks.has(art.id))
                                      }
                                      onClick={() =>
                                        dispatch({
                                          type: 'print-size-selected',
                                          positionId: p.id,
                                          size: i,
                                        })
                                      }
                                    >
                                      <span>{printSizeDisplayLabel(pos, i)}</span>
                                      {sizePriceLabel(pos, p, i) && <small>{sizePriceLabel(pos, p, i)}</small>}
                                    </button>
                                  ))}
                                </div>
                              </fieldset>
                            )}
                            <PrintQualityNote
                              notes={blurry
                                .filter((placement) => placement.id === p.id)
                                .map((placement) => printQualityMessage(placement, { t, formatLocale }))}
                            />
                            {pos.methodIds.length === 1 ? (
                              <div className="fixed-method-detail">
                                {methodFor(p.method).description ? (
                                  <details>
                                    <summary className="method-detail-summary">
                                      <span className="method-detail-name">
                                        <span>{t('customer:artwork.method')}</span>
                                        <strong>{methodFor(p.method).label}</strong>
                                      </span>
                                      <IconChevronDown size={16} aria-hidden="true" />
                                    </summary>
                                    <p>{methodFor(p.method).description}</p>
                                  </details>
                                ) : (
                                  <div className="method-detail-summary">
                                    <span className="method-detail-name">
                                      <span>{t('customer:artwork.method')}</span>
                                      <strong>{methodFor(p.method).label}</strong>
                                    </span>
                                  </div>
                                )}
                              </div>
                            ) : pos.methodIds.length > 2 ? (
                              <>
                                <FloatingSelect
                                  className="method-select"
                                  label={t('customer:artwork.method')}
                                  value={p.method}
                                  name={`method-${p.id}`}
                                  onChange={(value) =>
                                    dispatch({
                                      type: 'print-method-selected',
                                      positionId: p.id,
                                      method: value,
                                    })
                                  }
                                >
                                  {pos.methodIds.map((id) => {
                                    const method = methodFor(id);
                                    return (
                                      <option key={id} value={id}>
                                        {method.label}
                                        {methodPriceLabel(pos, id) ? ` (${methodPriceLabel(pos, id)})` : ''}
                                      </option>
                                    );
                                  })}
                                </FloatingSelect>
                                {methodFor(p.method).description && <p>{methodFor(p.method).description}</p>}
                              </>
                            ) : (
                              <fieldset className="method-options">
                                <legend>{t('customer:artwork.method')}</legend>
                                {pos.methodIds.map((id) => {
                                  const method = methodFor(id);
                                  return (
                                    <label key={id}>
                                      <input
                                        type="radio"
                                        name={`method-${p.id}`}
                                        value={id}
                                        checked={p.method === id}
                                        disabled={
                                          !pos.dimensions.some((_, sizeIndex) =>
                                            isCombinationAvailable(pos.id, sizeIndex, id),
                                          )
                                        }
                                        onChange={() =>
                                          dispatch({
                                            type: 'print-method-selected',
                                            positionId: p.id,
                                            method: id,
                                          })
                                        }
                                      />
                                      <span>
                                        {method.label}
                                        {method.description && <small>{method.description}</small>}
                                      </span>
                                      {methodPriceLabel(pos, id) && <small>{methodPriceLabel(pos, id)}</small>}
                                    </label>
                                  );
                                })}
                              </fieldset>
                            )}
                            <div className="print-card-bottom">
                              <button type="button" onClick={() => removePrint(p.id)}>
                                {t(
                                  p.artworkId !== null
                                    ? 'customer:artwork.removeArtwork'
                                    : 'customer:quantities.remove',
                                )}
                              </button>
                            </div>
                          </PrintPanel>
                        </article>
                      );
                    })}
                  </div>
                  {prints.length > 0 && prints.length < positions.length && (
                    <button
                      type="button"
                      className="add-print"
                      onClick={() => requestPosition()}
                      disabled={prints.length === positions.length}
                    >
                      <span aria-hidden="true">+</span> {t('customer:artwork.addArtwork')}
                    </button>
                  )}
                </>
              )}
              {step === 1 && (
                <>
                  <QuantityEntry
                    config={config}
                    quantities={quantities}
                    colorRows={colorRows}
                    validationIssues={validationIssues}
                    onChange={changeQuantity}
                    onSelectRow={(color) => dispatch({ type: 'quantity-focused', color })}
                    onRemoveQuantity={(key) => dispatch({ type: 'quantity-removed', key })}
                    onRemoveRow={(color, name, nameSource) => {
                      dispatch({
                        type: 'color-row-removed',
                        color,
                        name,
                        ...(nameSource ? { nameSource } : {}),
                      });
                      window.requestAnimationFrame(() =>
                        panelRef.current
                          ?.querySelector<HTMLInputElement>('input[inputmode="numeric"]:enabled')
                          ?.focus(),
                      );
                    }}
                    onAddRow={() => openModal({ kind: 'colors', mode: 'add' })}
                  />
                  {config.productionOptions?.map((option) => (
                    <div className="review-section floating-select" key={option.id}>
                      <label htmlFor={`production-${option.id}`}>{option.label}</label>
                      <select
                        id={`production-${option.id}`}
                        value={workflow.productionChoices[option.id] ?? ''}
                        aria-invalid={
                          !option.values.some((value) => value.id === workflow.productionChoices[option.id]) ||
                          undefined
                        }
                        onChange={(event) =>
                          dispatch({
                            type: 'production-option-selected',
                            optionId: option.id,
                            valueId: event.currentTarget.value,
                          })
                        }
                      >
                        <option value="">{t('customer:artwork.chooseOption')}</option>
                        {option.values.map((value) => (
                          <option key={value.id} value={value.id}>
                            {value.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </>
              )}
              {step === 2 && (
                <ReviewPanel
                  {...(quoteStatus ? { quoteStatus } : {})}
                  productionChoices={workflow.productionChoices}
                  {...(printQuantity ? { printQuantity } : {})}
                  {...(quoteReview ? { quoteReview } : {})}
                  {...(onSelectQuoteGroup
                    ? {
                        onSelectQuoteGroup: (id: string) => {
                          if (id === quoteReview?.currentGroupId) dispatch({ type: 'step-selected', step: 1 });
                          else onSelectQuoteGroup(id);
                        },
                      }
                    : {})}
                  config={artworkOnly ? { ...config, artworkOnly: true } : config}
                  prints={prints}
                  artworks={artworks}
                  quantities={quantities}
                  colorRows={colorRows}
                  color={color}
                  onSelectColor={(id) => dispatch({ type: 'quantity-focused', color: id })}
                  onEditArtwork={(id) => {
                    selectPosition(id);
                    dispatch({ type: 'step-selected', step: 0 });
                    window.requestAnimationFrame(() => {
                      const heading = document.getElementById(`print-heading-${id}`);
                      heading?.scrollIntoView({ block: 'nearest' });
                      heading?.focus({ preventScroll: true });
                    });
                  }}
                  onEditQuantities={() => {
                    dispatch({ type: 'step-selected', step: 1 });
                    window.requestAnimationFrame(() => {
                      const field = panelRef.current?.querySelector<HTMLInputElement>(
                        'input[inputmode="numeric"]:enabled',
                      );
                      field?.scrollIntoView({ block: 'nearest' });
                      field?.focus({ preventScroll: true });
                    });
                  }}
                />
              )}
              {error && !modalKind && (
                <p className="form-error" role="alert">
                  <IconAlertTriangle size={17} />
                  {error}
                </p>
              )}
            </section>
            {hasFooter && (
              <footer className="panel-footer">
                {toast}
                <LiveMessage
                  event={workflow.commit}
                  text={
                    cartCompletion
                      ? cartOpening
                        ? [
                            ...(cartCompletion.operation === 'added' ? [`${t('customer:chrome.added')}.`] : []),
                            t('customer:chrome.openingCart'),
                          ].join(' ')
                        : t('customer:chrome.viewCart')
                      : reviewUpdated
                        ? t('customer:review.updated')
                        : cartLimitText
                  }
                />
                {reviewUpdated && <p className="review-updated">{t('customer:review.updated')}</p>}
                {failureView && (
                  <div className="cart-submit-error" role="alert">
                    <IconAlertTriangle size={18} />
                    <span id="cart-failure">{failureView.detail || message(failureView.message)}</span>
                  </div>
                )}
                {cartLimitText && <p className="quantity-cart-limit">{cartLimitText}</p>}
                {validationIssues.length > 0 && (
                  <button type="button" className="validation-return" onClick={showValidation}>
                    {t('customer:validation.issueCount', {
                      count: validationIssues.length,
                    })}
                  </button>
                )}
                <div className="footer-price">
                  <span>
                    {step === 2 && designReview && designReview.customizedQuantity > qty
                      ? t('customer:review.allCustomizedItems', {
                          formattedCount: itemCount(designReview.customizedQuantity, formatLocale).formattedCount,
                        })
                      : qty
                        ? t('customer:quantities.quantityCount', itemCount(qty, formatLocale))
                        : t(variantPricesDiffer ? 'customer:chrome.perItemFrom' : 'customer:chrome.perItem')}
                  </span>
                  <strong>
                    {step === 2 && quoteStatus
                      ? t(
                          quoteStatus === 'unavailable'
                            ? 'common:summary.unavailable'
                            : 'customer:chrome.calculatingQuote',
                        )
                      : step === 2 && designReview
                        ? designReview.totalMinor !== undefined
                          ? reviewMoney(designReview, designReview.totalMinor, moneyLocale)
                          : t('common:summary.unavailable')
                        : money(
                            qty
                              ? hasQuantityErrors
                                ? BigInt(unit) * BigInt(qty)
                                : totalPrice(prints, quantities)
                              : unit,
                          )}
                  </strong>
                </div>
                {quoteReview && quoteBreakdown && (
                  <dl className="review-costs footer-quote-breakdown">
                    <div>
                      <dt>{t('customer:review.items')}</dt>
                      <dd>
                        <bdi>{reviewMoney(quoteReview, quoteBreakdown.base, moneyLocale)}</bdi>
                      </dd>
                    </div>
                    <div>
                      <dt>{t('customer:review.customizationPrice')}</dt>
                      <dd>
                        <bdi>{reviewMoney(quoteReview, quoteBreakdown.customization, moneyLocale)}</bdi>
                      </dd>
                    </div>
                  </dl>
                )}
                {quoteReview && cartTotal !== undefined && (
                  <dl className="review-costs footer-cart-total">
                    <div>
                      <dt>
                        {t('customer:review.allCustomizedItems', {
                          formattedCount: itemCount(quoteReview.customizedQuantity, formatLocale).formattedCount,
                        })}
                      </dt>
                      <dd>
                        <bdi>{reviewMoney(quoteReview, cartTotal, moneyLocale)}</bdi>
                      </dd>
                    </div>
                  </dl>
                )}
                <div className="footer-buttons">
                  {step > 0 && (
                    <button
                      type="button"
                      className="back-button"
                      aria-label={t('customer:steps.previousStep')}
                      disabled={workflow.commit.kind === 'pending' || !!cartCompletion}
                      onClick={() => changeStep({ type: 'step-selected', step: step === 2 ? 1 : 0 })}
                    >
                      <IconArrowLeft size={19} />
                    </button>
                  )}
                  <button
                    type="button"
                    ref={footerRef}
                    className={`primary-button ${step === 2 ? 'cart-button' : ''}`}
                    disabled={
                      footerBusy ||
                      (step === 2 &&
                        !!ports.review &&
                        (!editing || unappliedDraft) &&
                        !runtime.prepared &&
                        !quoteExpired &&
                        !failureView) ||
                      (step === 1 && !quantitiesLayout.cells.some((cell) => cell.available)) ||
                      // Retry waits for the server's Retry-After; the runtime's timer releases it.
                      (step === 2 && !!failureView?.waiting)
                    }
                    aria-busy={footerBusy}
                    // Not `disabled`, which would drop the focus while the cart opens.
                    aria-disabled={cartOpening || undefined}
                    // The focus this button gets back would cut the alert short, so the button says the cause too.
                    aria-describedby={failureView ? 'cart-failure' : undefined}
                    onClick={() => {
                      if (cartCompletion) {
                        if (!cartOpening) onCartCompletion?.(cartCompletion, false);
                        return;
                      }
                      footerPressed.current = step === 2;
                      if (step !== 2) goNext();
                      else (failureAction?.run ?? (editing && !unappliedDraft ? returnToProduct : addToCart))();
                    }}
                  >
                    {cartCompletion
                      ? t(cartOpening ? 'customer:chrome.openingCart' : 'customer:chrome.viewCart')
                      : footerBusy
                        ? workflow.commit.kind === 'preparing'
                          ? t('customer:chrome.preparingQuote')
                          : editing
                            ? t('customer:steps.updatingCart')
                            : t('customer:steps.addingToCart')
                        : failureAction
                          ? failureAction.label
                          : step === 0
                            ? t('customer:steps.chooseQuantities')
                            : step === 1
                              ? t('customer:steps.review')
                              : addLabel}
                    {cartOpening ? (
                      <IconCheck size={18} />
                    ) : (
                      step === 2 && (failureAction?.cart ?? true) && <IconShoppingCart size={18} />
                    )}
                  </button>
                </div>
              </footer>
            )}
          </section>
        </main>
        <LiveMessage event={recovery} text={notice} />
        {/* Said again for another image, and for another size that needs other pixels. */}
        <LiveMessage
          event={blurry.map((placement) => placement.artworkId).join()}
          text={printQualityAnnouncement(blurry, { t, formatLocale })}
        />
        <LiveMessage
          event={changedSize}
          text={
            changedSize && printedSizes[changedSize.id]
              ? t('customer:artwork.placementMessage', {
                  positionName: positionFor(changedSize.id).name,
                  message: printedSizes[changedSize.id] ?? '',
                })
              : ''
          }
        />
        {!hasFooter && toast}
        {modalKind && (
          // biome-ignore lint/a11y/useKeyWithClickEvents: Escape and the close button use the same dismissal path as the backdrop.
          <dialog
            className={dialogClassName}
            onCancel={(e) => {
              // Dismissing a file picker sends a bubbling cancel from its input.
              if (e.target !== e.currentTarget) return;
              e.preventDefault();
              requestCloseModal();
            }}
            onClick={(e) => {
              const bounds = e.currentTarget.getBoundingClientRect();
              if (
                e.target === e.currentTarget &&
                (e.clientX < bounds.left ||
                  e.clientX > bounds.right ||
                  e.clientY < bounds.top ||
                  e.clientY > bounds.bottom)
              )
                requestCloseModal();
            }}
            aria-labelledby="dialog-title"
            aria-describedby={
              modalKind === 'confirm-close' || modalKind === 'confirm-upload-cancel' || modalKind === 'resume-draft'
                ? 'close-dialog-help'
                : undefined
            }
          >
            <div className="dialog-header">
              <div>
                <h2 id="dialog-title">
                  {modalKind === 'confirm-upload-cancel'
                    ? t('customer:artwork.cancelTitle')
                    : modalKind === 'confirm-close'
                      ? t(editing ? 'customer:close.titleFromCart' : 'customer:close.title')
                      : modalKind === 'resume-draft'
                        ? t('customer:resume.title')
                        : modalKind === 'artwork'
                          ? t('customer:artwork.dialogArtworkTitle', {
                              positionName: positionFor(artworkTarget).name,
                            })
                          : modalKind === 'positions'
                            ? t('customer:artwork.dialogPositionsTitle')
                            : t('customer:artwork.dialogOptionTitle')}
                  {modalKind === 'colors' && pickerColors.length > 12 && (
                    <small className="dialog-count">
                      {' '}
                      {pickerColors.length}
                      <span className="sr-only"> {t('customer:artwork.optionsAvailable')}</span>
                    </small>
                  )}
                </h2>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label={t('customer:artwork.closeDialog')}
                onClick={requestCloseModal}
              >
                <IconX size={22} />
              </button>
            </div>
            {modalKind === 'confirm-close' && (
              <DialogDecision
                help={t(editing ? 'customer:close.helpFromCart' : 'customer:close.help')}
                leave={t('customer:close.leave')}
                onLeave={returnToProduct}
                keep={t('customer:close.keepEditing')}
                onKeep={closeModal}
              />
            )}
            {modalKind === 'resume-draft' && (
              <DialogDecision
                help={t('customer:resume.help')}
                leave={t('customer:resume.startNew')}
                onLeave={() => {
                  newDesign();
                  onDraftDiscarded?.();
                }}
                keep={t('customer:resume.continue')}
                onKeep={closeModal}
              />
            )}
            {modalKind === 'confirm-upload-cancel' && (
              <DialogDecision
                fileName={uploadFileName}
                help={t('customer:artwork.cancelHelp')}
                leave={t('customer:artwork.cancelUpload')}
                onLeave={confirmUploadCancellation}
                keep={t('customer:artwork.keepUploading')}
                onKeep={keepUploading}
              />
            )}
            {modalKind === 'artwork' && (
              <ArtworkDialogBody
                upload={workflow.upload}
                error={error}
                retryFile={retryFile.current}
                // Files from an earlier visit have no name to choose them by.
                artworks={receivedArtwork ? artworks.filter((art) => art.name) : artworks}
                canDefer={canDeferArtwork(artworkTarget)}
                onFile={(file) => void upload(file)}
                onCancelUpload={() => runtime.cancelUpload()}
                onChoose={(id) => applyArtwork(id, artworkTarget)}
                onClose={closeModal}
              />
            )}
            {modalKind === 'colors' && (
              <ColorPicker
                colors={pickerColors}
                selected={color}
                presentation={config.optionPresentation}
                onChoose={(id) => {
                  if (colorMode === 'add') {
                    dispatch({ type: 'color-added', color: id });
                  } else chooseColor(id);
                  closeModal();
                }}
              />
            )}
            {modalKind === 'positions' && (
              <PositionPicker
                config={artworkOnly ? { ...config, artworkOnly: true } : config}
                color={color}
                usedIds={prints.map((p) => p.id)}
                initialView={placementView}
                imageAspectFor={imageAspectFor}
                onChoose={addPosition}
              />
            )}
            {error && modalKind !== 'artwork' && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
          </dialog>
        )}
      </div>
      {closedView}
    </>
  );
}
interface PrintPanelProps {
  expanded: boolean;
  id: string;
  labelledBy: string;
  children: ComponentChildren;
}

function PrintPanel({ expanded, id, labelledBy, children }: PrintPanelProps) {
  return (
    <section id={id} className="print-panel" hidden={!expanded} aria-labelledby={labelledBy}>
      <div className="print-card-body">{children}</div>
    </section>
  );
}

/** The body of a dialog that asks before something is lost. Keeping it takes the focus when the dialog opens. */
function DialogDecision(props: {
  fileName?: string | undefined;
  help: string;
  leave: string;
  onLeave: () => void;
  keep: string;
  onKeep: () => void;
}) {
  return (
    <>
      {props.fileName && (
        <div className="upload-filename">
          <FileName name={props.fileName} />
        </div>
      )}
      <p id="close-dialog-help" className="close-dialog-help">
        {props.help}
      </p>
      <div className="close-dialog-actions">
        <button type="button" className="secondary-button" onClick={props.onLeave}>
          {props.leave}
        </button>
        <button type="button" className="primary-button" data-keep-editing onClick={props.onKeep}>
          {props.keep}
        </button>
      </div>
    </>
  );
}
