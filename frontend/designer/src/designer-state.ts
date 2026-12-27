import { type CommitFailure, isQuantityFailure } from './commit-failure';
import type { ProductConfig } from './config';
import {
  type Artwork,
  type ColorId,
  type Design,
  isValidQuantity,
  type Position,
  type PositionId,
  type Print,
  type Quantities,
  type VariantMatrixCell,
  type View,
} from './model';
import type { PercentPoint } from './position-geometry';
import { samePoint } from './position-geometry';
import type { CartReceipt } from './runtime';

type DesignerStep = 0 | 1 | 2;

export type DesignerModal =
  | { kind: 'closed' }
  | { kind: 'artwork'; positionId: PositionId }
  | { kind: 'positions'; view: View | null }
  | { kind: 'colors'; mode: 'choose' | 'add' }
  | { kind: 'confirm-close' }
  | { kind: 'confirm-upload-cancel'; positionId: PositionId; destination: 'artwork' | 'customizer' }
  | { kind: 'switch-design'; design: Design }
  | { kind: 'resume-draft' };

/** `rate-limited` is the owner's upload quota, not the visitor's session limit. `too-large-to-process` is within the
 * pixel limits: a smaller file helps. */
export type UploadFailureReason =
  | 'file-too-large'
  | 'unsupported-file-type'
  | 'read-failed'
  | 'upload-failed'
  | 'processing-failed'
  | 'processing-timeout'
  | 'inspection-rejected'
  | 'dimensions-too-large'
  | 'too-large-to-process'
  | 'artwork-expired'
  | 'session-limited'
  | 'rate-limited';

export type UploadState =
  | { kind: 'idle' }
  | { kind: 'reading'; token: number; target: PositionId; phase?: 'uploading' | 'processing'; fileName?: string }
  | {
      kind: 'failed';
      token: number;
      target: PositionId;
      reason: UploadFailureReason;
      retryAfterSeconds?: number;
      fileName?: string;
    };

export type RecoveryState =
  | { kind: 'none' }
  | { kind: 'removed-position'; token: number; print: Print }
  | {
      kind: 'removed-color';
      token: number;
      color: ColorId;
      colorName: string;
      colorNameSource?: 'generic-selection';
      index: number;
      quantities: Quantities;
    }
  | {
      kind: 'message';
      token: number;
      reason: 'artwork-restored' | 'items-restored' | 'draft-unavailable' | 'product-changed';
    };

interface DesignerRules {
  product?: ProductConfig;
  positions: readonly Position[];
  colorIds: readonly ColorId[];
  sizeIds: readonly string[];
  availableSizes: Readonly<Record<ColorId, readonly string[] | undefined>>;
  variantMatrix?: readonly VariantMatrixCell[] | undefined;
  productionOptions?: readonly { id: string; valueIds: readonly string[] }[];
  maxQuantity: number;
  deferablePositions: readonly PositionId[];
}

interface StartingSelection {
  color: ColorId;
  size: string;
  quantity: number;
}

export interface DesignerState {
  rules: DesignerRules;
  step: DesignerStep;
  view: View;
  color: ColorId;
  prints: Print[];
  active: PositionId;
  expanded: PositionId | null;
  artworks: Artwork[];
  positionUndo: Partial<Record<PositionId, Pick<Print, 'size' | 'position'>>>;
  quantities: Quantities;
  productPage: StartingSelection | null;
  /** Empty in a colour without the page's size. No unsaved work until the buyer changes it. */
  startingQuantities: Quantities | null;
  productionChoices: Record<string, string>;
  colorRows: ColorId[];
  baseline: Design | null;
  requiresCartReview: boolean;
  commit:
    | { kind: 'idle'; reviewUpdated?: true }
    | { kind: 'preparing'; requestId: string; design: Design }
    /** Silent re-proposal of an expired quote; the footer stays usable. */
    | { kind: 'refreshing'; requestId: string; design: Design }
    | { kind: 'pending'; requestId: string; design: Design }
    | ({ kind: 'failed' } & CommitFailure);
  completion: CartReceipt | null;
  editing: string | null;
  open: boolean;
  modal: DesignerModal;
  attemptedStep: DesignerStep | null;
  upload: UploadState;
  uploadVersion: number;
  recovery: RecoveryState;
  recoveryVersion: number;
}

export interface CreateDesignerStateInput {
  rules: DesignerRules;
  view: View;
  color: ColorId;
  prints: readonly Print[];
  active: PositionId;
  expanded: PositionId | null;
  artworks: readonly Artwork[];
  designerOpen: boolean;
  initialDesign?: Design;
  initialBaseline?: Design;
  requiresCartReview?: boolean;
  /** Opens behind the resume prompt: closing it continues, `new-design-requested` starts clean. */
  resumeDraft?: Design;
  draftUnavailable?: boolean;
  productChanged?: boolean;
}

export type DesignerEvent =
  | { type: 'production-option-selected'; optionId: string; valueId: string }
  | { type: 'step-selected'; step: DesignerStep }
  | { type: 'step-advanced' }
  | { type: 'validation-attempted'; step: DesignerStep }
  | { type: 'validation-cleared' }
  | { type: 'view-selected'; view: View }
  | { type: 'color-selected'; color: ColorId }
  /** Only a fresh, untouched design follows it. */
  | ({ type: 'product-page-selection-hinted' } & StartingSelection)
  | { type: 'color-added'; color: ColorId }
  | {
      type: 'color-row-removed';
      color: ColorId;
      name: string;
      nameSource?: 'generic-selection';
    }
  | { type: 'quantity-entered'; color: ColorId; size: string; value: number }
  | { type: 'quantity-focused'; color: ColorId }
  | { type: 'quantity-removed'; key: string }
  | { type: 'cart-line-observed'; design: Design }
  | { type: 'position-selected'; positionId: PositionId }
  | { type: 'position-expanded'; positionId: PositionId | null }
  | { type: 'position-added'; print: Print }
  | { type: 'position-removed'; positionId: PositionId }
  | { type: 'print-size-selected'; positionId: PositionId; size: number }
  | { type: 'print-method-selected'; positionId: PositionId; method: string }
  | {
      type: 'position-committed';
      positionId: PositionId;
      size: number;
      position: PercentPoint | undefined;
    }
  | { type: 'position-undone'; positionId: PositionId }
  | { type: 'artwork-preview-expired'; id: string; expectedExpiry: string | undefined }
  | { type: 'artwork-preview-refreshed'; artwork: Artwork; expectedExpiry: string | undefined }
  | { type: 'artwork-unavailable'; id: string; expectedExpiry: string | undefined }
  | { type: 'artwork-applied'; positionId: PositionId; artworkId: string }
  | { type: 'cart-commit-requested'; requestId: string; design: Design; preparation?: boolean; refresh?: boolean }
  | { type: 'cart-mutation-started'; requestId: string }
  | { type: 'cart-preparation-started'; requestId: string }
  | { type: 'cart-commit-succeeded'; requestId: string; receipt: CartReceipt }
  | { type: 'cart-commit-failed'; requestId: string; failure: CommitFailure }
  | { type: 'cart-commit-retry-ready' }
  | { type: 'cart-commit-canceled' }
  | { type: 'cart-review-renewed'; requestId: string }
  | { type: 'product-design-edit-requested'; design: Design }
  | { type: 'product-design-switch-confirmed' }
  | { type: 'new-design-requested' }
  | { type: 'product-return-requested' }
  | { type: 'close-requested' }
  | { type: 'upload-close-requested' }
  | { type: 'upload-continue-requested' }
  | { type: 'designer-reopened' }
  | { type: 'location-observed'; designerOpen: boolean }
  | { type: 'modal-opened'; modal: Exclude<DesignerModal, { kind: 'closed' }> }
  | { type: 'modal-closed' }
  | {
      type: 'upload-rejected';
      token: number;
      target: PositionId;
      reason: UploadFailureReason;
      fileName?: string;
    }
  | { type: 'upload-progress'; token: number; target: PositionId; phase: 'uploading' | 'processing' }
  | { type: 'upload-started'; token: number; target: PositionId; fileName?: string }
  | { type: 'upload-canceled' }
  | {
      type: 'upload-succeeded';
      token: number;
      target: PositionId;
      artwork: Artwork;
    }
  | {
      type: 'upload-failed';
      token: number;
      target: PositionId;
      reason: Exclude<UploadFailureReason, 'file-too-large' | 'unsupported-file-type'>;
      retryAfterSeconds?: number;
    }
  | { type: 'recovery-undone' }
  | { type: 'recovery-dismissed' }
  | { type: 'recovery-expired'; token: number };

const closedModal: DesignerModal = { kind: 'closed' };
const noUpload: UploadState = { kind: 'idle' };
const noRecovery: RecoveryState = { kind: 'none' };

export function createDesignerState(input: CreateDesignerStateInput): DesignerState {
  const initial: DesignerState = {
    rules: input.rules,
    step: 0,
    view: input.view,
    color: input.color,
    prints: input.prints.map(copyPrint),
    active: input.active,
    expanded: input.expanded,
    artworks: input.artworks.map((artwork) => ({ ...artwork })),
    positionUndo: {},
    quantities: {},
    productPage: null,
    startingQuantities: null,
    productionChoices: defaultProductionChoices(input.rules),
    colorRows: [input.color],
    baseline: null,
    requiresCartReview: input.requiresCartReview ?? false,
    commit: { kind: 'idle' },
    completion: null,
    editing: null,
    open: input.designerOpen,
    modal: closedModal,
    attemptedStep: null,
    upload: noUpload,
    uploadVersion: 0,
    recovery: noRecovery,
    recoveryVersion: 0,
  };
  if (input.resumeDraft)
    return {
      ...loadCartDesign(initial, input.resumeDraft),
      editing: null,
      baseline: null,
      modal: { kind: 'resume-draft' },
    };
  const loaded = input.initialDesign ? loadCartDesign(initial, input.initialDesign) : initial;
  const state = input.initialBaseline ? { ...loaded, baseline: copyDesign(input.initialBaseline) } : loaded;
  if (input.productChanged) return setRecoveryMessage(state, 'product-changed');
  return input.draftUnavailable ? setRecoveryMessage(state, 'draft-unavailable') : state;
}

type Choices = Pick<DesignerState, 'prints' | 'quantities' | 'productionChoices'>;

function fitChoices(choices: Choices, from: DesignerRules, to: DesignerRules) {
  let artworkLost = false;
  let itemsLost = false;
  const prints = choices.prints.flatMap((print) => {
    const position = to.positions.find((entry) => entry.id === print.id);
    const sizeId = from.positions.find((entry) => entry.id === print.id)?.sizeIds?.[print.size];
    const size = sizeId === undefined ? print.size : (position?.sizeIds?.indexOf(sizeId) ?? -1);
    const next = { ...copyPrint(print), size };
    if (
      !position ||
      !isAllowedPrint({ rules: to }, next) ||
      (print.artworkId === 'later' && !to.deferablePositions.includes(print.id))
    ) {
      artworkLost = true;
      return [];
    }
    if (print.position && !position.movementArea) {
      artworkLost = true;
      next.position = undefined;
    }
    return [next];
  });
  const quantities = Object.fromEntries(
    Object.entries(choices.quantities).flatMap(([key, value]) => {
      const next = fitCell(key, from, to);
      if (!next && value) itemsLost = true;
      return next ? [[next, value]] : [];
    }),
  );
  const productionChoices = Object.fromEntries(
    Object.entries(choices.productionChoices).filter(([id, value]) =>
      to.productionOptions?.some((option) => option.id === id && option.valueIds.includes(value)),
    ),
  );
  return { choices: { prints, quantities, productionChoices }, artworkLost, itemsLost };
}

function fitCell(key: string, from: DesignerRules, to: DesignerRules): string | undefined {
  const variantId = from.variantMatrix?.find((cell) => `${cell.rowId}:${cell.columnId}` === key)?.variantId;
  if (variantId !== undefined && to.variantMatrix) {
    const cell = to.variantMatrix.find((entry) => entry.variantId === variantId);
    return cell && `${cell.rowId}:${cell.columnId}`;
  }
  return to.colorIds.some((color) => to.sizeIds.some((size) => `${color}:${size}` === key)) ? key : undefined;
}

/** Only what the shopper sees of their own choices is worth a message. */
function ownTerms({ prints, quantities, productionChoices }: Choices, product: ProductConfig) {
  return JSON.stringify([
    prints.map(({ id, method: methodId, size }) => {
      const position = product.positions.find((entry) => entry.id === id);
      const method = product.methods.find((entry) => entry.id === methodId);
      return [
        position?.name,
        position?.sizeLabels?.[size],
        position?.dimensions[size],
        position?.printAreasMm?.[size],
        position?.sizeBounds?.[size],
        method?.defaultLabel ?? method?.label,
        position?.methodSizePrices[methodId]?.[size],
      ];
    }),
    (product.variantMatrix ?? []).flatMap(({ rowId, columnId, variantId, available }) =>
      quantities[`${rowId}:${columnId}`]
        ? [[variantId, available, product.variantBasePrices?.[variantId] ?? product.basePrice]]
        : [],
    ),
    (product.productionOptions ?? []).map((option) => [
      option.label,
      option.values.find((value) => value.id === productionChoices[option.id])?.label,
    ]),
  ]);
}

/** A choice the product no longer offers is left out, never exchanged for another one. */
export function followProduct(state: DesignerState, rules: DesignerRules): DesignerState {
  const from = state.rules;
  if (from === rules) return state;
  const { product: before } = from;
  const { product } = rules;
  if (!before || !product || before === product) return { ...state, rules };
  const { choices, artworkLost, itemsLost } = fitChoices(state, from, rules);
  const next: DesignerState = { ...state, rules, ...choices };
  const choiceMissing = isProductionChoicesValid(state) && !isProductionChoicesValid(next);
  const rowOf = (row: ColorId) => {
    if (rules.colorIds.includes(row)) return row;
    const variants = from.variantMatrix?.filter((cell) => cell.rowId === row).map((cell) => cell.variantId);
    return rules.variantMatrix?.find((cell) => variants?.includes(cell.variantId))?.rowId;
  };
  const rows = [
    ...new Set([
      ...state.colorRows.flatMap((row) => rowOf(row) ?? []),
      ...rules.colorIds.filter((row) => rules.sizeIds.some((size) => !!choices.quantities[`${row}:${size}`])),
    ]),
  ];
  const color = rowOf(state.color) ?? rows[0] ?? rules.colorIds[0] ?? state.color;
  const offers = (id: PositionId) => rules.positions.some((position) => position.id === id);
  const missing = artworkLost
    ? state.prints.find((print) => offers(print.id) && !choices.prints.some(({ id }) => id === print.id))?.id
    : undefined;
  const active =
    missing ??
    (offers(state.active) ? state.active : (choices.prints[0]?.id ?? rules.positions[0]?.id ?? state.active));
  const keepsView = !missing && product.views.some((view) => view.id === state.view);
  const { modal, recovery, productPage, startingQuantities, baseline } = state;
  const closes =
    ('positionId' in modal && !choices.prints.some(({ id }) => id === modal.positionId)) ||
    (modal.kind === 'positions' && !product.views.some((view) => view.id === modal.view));
  const step = Math.min(state.step, artworkLost ? 0 : itemsLost || choiceMissing ? 1 : 2) as DesignerStep;
  const followed: DesignerState = {
    ...next,
    step,
    attemptedStep: step === state.step ? state.attemptedStep : null,
    color,
    colorRows: rows.length ? rows : [color],
    active,
    expanded: choices.prints.some(({ id }) => id === state.expanded) ? state.expanded : null,
    view: keepsView ? state.view : (rules.positions.find(({ id }) => id === active)?.view ?? state.view),
    positionUndo: before.id === product.id ? state.positionUndo : {},
    productPage:
      productPage &&
      fitCell(`${productPage.color}:${productPage.size}`, from, rules) === `${productPage.color}:${productPage.size}`
        ? productPage
        : null,
    startingQuantities:
      startingQuantities &&
      fitChoices({ ...next, prints: [], quantities: startingQuantities }, from, rules).choices.quantities,
    baseline: baseline && fitBaseline(baseline, from, rules),
    recovery:
      (recovery.kind === 'removed-position' &&
        !fitChoices({ ...next, prints: [recovery.print] }, from, rules).choices.prints.length) ||
      (recovery.kind === 'removed-color' && !rules.colorIds.includes(recovery.color))
        ? noRecovery
        : recovery,
    ...(closes ? { modal: closedModal, upload: noUpload } : {}),
  };
  const changed = artworkLost || itemsLost || choiceMissing || ownTerms(state, before) !== ownTerms(choices, product);
  if (!changed || state.completion) return followed;
  // Its line already says to check the price.
  const commit: DesignerState['commit'] = followed.commit.kind === 'idle' ? { kind: 'idle' } : followed.commit;
  return setRecoveryMessage({ ...followed, commit }, 'product-changed');
}

function fitBaseline(baseline: Design, from: DesignerRules, to: DesignerRules): Design {
  const productionChoices = Object.fromEntries(
    (baseline.options ?? []).map((option) => [option.optionId, option.valueId]),
  );
  const { choices } = fitChoices({ ...baseline, productionChoices }, from, to);
  return {
    ...copyDesign(baseline),
    prints: choices.prints,
    quantities: choices.quantities,
    ...(baseline.options
      ? { options: baseline.options.filter((option) => option.optionId in choices.productionChoices) }
      : {}),
  };
}

export function designerReducer(state: DesignerState, event: DesignerEvent): DesignerState {
  if (
    state.commit.kind === 'pending' &&
    ![
      'cart-mutation-started',
      'cart-preparation-started',
      'cart-commit-succeeded',
      'cart-commit-failed',
      'cart-commit-canceled',
      'cart-review-renewed',
      'product-return-requested',
      'close-requested',
      'location-observed',
      'artwork-preview-expired',
      'artwork-preview-refreshed',
      'artwork-unavailable',
    ].includes(event.type)
  )
    return state;
  if (
    state.completion?.authority === 'shopify' &&
    ![
      'product-return-requested',
      'close-requested',
      'designer-reopened',
      'location-observed',
      'artwork-preview-expired',
      'artwork-preview-refreshed',
      'artwork-unavailable',
    ].includes(event.type)
  )
    return state;
  switch (event.type) {
    case 'artwork-preview-expired':
    case 'artwork-preview-refreshed':
    case 'artwork-unavailable': {
      const id = event.type === 'artwork-preview-refreshed' ? event.artwork.id : event.id;
      const current = state.artworks.find((artwork) => artwork.id === id);
      if (!current || current.previewExpiresAt !== event.expectedExpiry) return state;
      if (event.type === 'artwork-unavailable')
        return { ...state, artworks: state.artworks.filter((artwork) => artwork.id !== id) };
      if (event.type === 'artwork-preview-expired' && !current.url) return state;
      return {
        ...state,
        artworks: state.artworks.map((artwork) =>
          artwork.id !== id
            ? artwork
            : event.type === 'artwork-preview-expired'
              ? { ...artwork, url: '' }
              : { ...event.artwork },
        ),
      };
    }
    case 'production-option-selected': {
      const definition = state.rules.productionOptions?.find((option) => option.id === event.optionId);
      if (!definition || (event.valueId !== '' && !definition.valueIds.includes(event.valueId))) return state;
      const next = { ...state.productionChoices };
      if (event.valueId === '') delete next[event.optionId];
      else next[event.optionId] = event.valueId;
      return { ...state, productionChoices: next };
    }

    case 'step-selected':
      return enterStep(state, event.step);
    case 'step-advanced':
      return {
        ...enterStep(state, Math.min(2, state.step + 1) as DesignerStep),
        attemptedStep: null,
      };
    case 'validation-attempted':
      return { ...state, attemptedStep: event.step };
    case 'validation-cleared':
      return { ...state, attemptedStep: null };
    case 'view-selected':
      return { ...state, view: event.view };
    case 'color-selected':
      // Another colour replaces the product page's, instead of being ordered beside it.
      return hasStartingQuantities(state)
        ? startFromProductPage(withoutQuantityFailure(state), event.color)
        : selectColor(state, event.color);
    case 'product-page-selection-hinted': {
      const { color, size, quantity } = event;
      const hinted = { ...state, productPage: { color, size, quantity } };
      if (isUntouchedDesign(state)) return startFromProductPage(hinted);
      // The page can answer after the buyer began: its quantity still counts.
      return state.step < 2 && hasUntouchedQuantities(state) ? startFromProductPage(hinted, state.color) : hinted;
    }
    case 'color-added':
      if (!state.rules.colorIds.includes(event.color)) return state;
      return {
        ...state,
        color: event.color,
        colorRows: state.colorRows.includes(event.color) ? state.colorRows : [...state.colorRows, event.color],
        recovery: clearMatchingColorRecovery(state.recovery, event.color),
      };
    case 'color-row-removed':
      return withoutQuantityFailure(removeColorRow(state, event.color, event.name, event.nameSource));
    case 'quantity-entered': {
      if (!isAvailableSize(state, event.color, event.size)) return state;
      // The input boundary sends zero only for a deliberately empty field.
      const value = event.value;
      return {
        ...withoutQuantityFailure(state),
        color: event.color,
        colorRows: state.colorRows.includes(event.color) ? state.colorRows : [...state.colorRows, event.color],
        recovery: clearMatchingColorRecovery(state.recovery, event.color),
        quantities: {
          ...state.quantities,
          [`${event.color}:${event.size}`]: value,
        },
      };
    }
    case 'quantity-focused':
      return state.rules.colorIds.includes(event.color) ? { ...state, color: event.color } : state;
    case 'cart-line-observed':
      return observeCartLine(state, event.design);
    case 'quantity-removed':
      return Object.hasOwn(state.quantities, event.key)
        ? {
            ...withoutQuantityFailure(state),
            quantities: Object.fromEntries(Object.entries(state.quantities).filter(([key]) => key !== event.key)),
          }
        : state;
    case 'position-selected':
      return selectPosition(state, event.positionId);
    case 'position-expanded':
      return { ...state, expanded: event.positionId };
    case 'position-added': {
      if (!state.rules.positions.some((position) => position.id === event.print.id)) return state;
      const prints = state.prints.some((print) => print.id === event.print.id)
        ? state.prints
        : [...state.prints, copyPrint(event.print)];
      const next = { ...state, prints, step: 0 as const };
      const selected = selectPosition(next, event.print.id);
      return {
        ...selected,
        modal: closedModal,
        upload: noUpload,
        recovery: clearMatchingPositionRecovery(state.recovery, event.print.id),
      };
    }
    case 'position-removed':
      return removePosition(state, event.positionId);
    case 'print-size-selected':
      return selectPrintSize(state, event.positionId, event.size);
    case 'print-method-selected':
      return selectPrintMethod(state, event.positionId, event.method);
    case 'position-committed': {
      const current = state.prints.find((print) => print.id === event.positionId);
      if (!current) return state;
      return commitPosition(state, {
        ...current,
        size: event.size,
        position: event.position,
      });
    }
    case 'position-undone':
      return undoPosition(state, event.positionId);
    case 'artwork-applied':
      return applyArtwork(state, event.positionId, event.artworkId);
    case 'cart-commit-requested': {
      const design = buildCommitDesign(event.preparation ? { ...state, step: 2 } : state, event.design.id);
      const kind = !event.preparation ? 'pending' : event.refresh ? 'refreshing' : 'preparing';
      return design ? { ...state, commit: { kind, requestId: event.requestId, design } } : state;
    }
    case 'cart-mutation-started':
      return state.commit.kind === 'preparing' && state.commit.requestId === event.requestId
        ? { ...state, commit: { ...state.commit, kind: 'pending' } }
        : state;
    case 'cart-preparation-started':
      return state.commit.kind === 'pending' && state.commit.requestId === event.requestId
        ? { ...state, commit: { ...state.commit, kind: 'preparing' } }
        : state;
    case 'cart-commit-succeeded': {
      const pending = state.commit;
      if (
        pending.kind !== 'pending' ||
        pending.requestId !== event.requestId ||
        !state.open ||
        event.receipt.kind !== 'applied' ||
        event.receipt.requestId !== event.requestId ||
        event.receipt.designId !== pending.design.id ||
        event.receipt.operation !== (state.editing ? 'updated' : 'added') ||
        !['local-preview', 'shopify'].includes(event.receipt.authority) ||
        (event.receipt.authority === 'shopify' && !pending.design.variants?.length)
      )
        return state;
      return {
        ...state,
        baseline: copyDesign(pending.design),
        requiresCartReview: false,
        editing: pending.design.id,
        open: event.receipt.authority === 'shopify',
        completion: event.receipt,
        commit: { kind: 'idle' },
        modal: closedModal,
        recovery: noRecovery,
        upload: noUpload,
      };
    }
    case 'cart-commit-failed':
      return (state.commit.kind === 'pending' ||
        state.commit.kind === 'preparing' ||
        state.commit.kind === 'refreshing') &&
        state.commit.requestId === event.requestId
        ? {
            ...state,
            // No price can be prepared while a new option is missing: its step asks for it.
            commit:
              'preparation' in event.failure && event.failure.preparation && !isProductionChoicesValid(state)
                ? { kind: 'idle' }
                : { kind: 'failed', ...event.failure },
          }
        : state;
    case 'cart-commit-retry-ready':
      return state.commit.kind === 'failed' && 'waiting' in state.commit && state.commit.waiting
        ? { ...state, commit: { ...state.commit, waiting: false } }
        : state;
    case 'cart-commit-canceled':
      return state.commit.kind === 'pending' || state.commit.kind === 'preparing' || state.commit.kind === 'refreshing'
        ? { ...state, commit: { kind: 'idle' } }
        : state;
    case 'cart-review-renewed':
      return (state.commit.kind === 'pending' || state.commit.kind === 'preparing') &&
        state.commit.requestId === event.requestId
        ? {
            ...state,
            commit:
              state.recovery.kind === 'message' && state.recovery.reason === 'product-changed'
                ? { kind: 'idle' }
                : { kind: 'idle', reviewUpdated: true },
          }
        : state;
    case 'product-design-edit-requested':
      return requestProductDesignEdit(state, event.design);
    case 'product-design-switch-confirmed':
      return confirmProductDesignSwitch(state);
    case 'new-design-requested':
      return startNewDesign(state);
    case 'close-requested':
      if (!state.open) return state;
      // Keep these closes immediate: the write/edit guards would block another decision.
      if (state.commit.kind === 'pending' || state.completion)
        return designerReducer(state, { type: 'product-return-requested' });
      if (state.upload.kind === 'reading')
        return {
          ...state,
          modal: { kind: 'confirm-upload-cancel', positionId: state.upload.target, destination: 'customizer' },
        };
      // The upload dialog closes here, so a rejected upload's error ends with it.
      if (asksBeforeClosing(state)) return { ...state, modal: { kind: 'confirm-close' }, upload: noUpload };
      return designerReducer(state, { type: 'product-return-requested' });
    case 'upload-close-requested':
      return state.modal.kind === 'artwork' && state.upload.kind === 'reading'
        ? {
            ...state,
            modal: { kind: 'confirm-upload-cancel', positionId: state.modal.positionId, destination: 'artwork' },
          }
        : state;
    case 'upload-continue-requested':
      return state.modal.kind === 'confirm-upload-cancel'
        ? { ...state, modal: { kind: 'artwork', positionId: state.modal.positionId } }
        : state;
    case 'product-return-requested':
      return {
        ...state,
        open: false,
        commit: { kind: 'idle' },
        completion: null,
        modal: closedModal,
        upload: noUpload,
        recovery: noRecovery,
      };
    case 'designer-reopened':
      return { ...state, open: true, completion: null };
    case 'location-observed':
      return {
        ...state,
        open: event.designerOpen,
        commit: { kind: 'idle' },
        completion: null,
        modal: closedModal,
        upload: noUpload,
      };
    case 'modal-opened':
      return { ...state, modal: event.modal, upload: noUpload };
    case 'modal-closed':
      return { ...state, modal: closedModal, upload: noUpload };
    case 'upload-rejected':
      return beginUploadFailure(state, event.token, event.target, event.reason, event.fileName);
    case 'upload-canceled':
      return state.upload.kind === 'idle'
        ? state
        : {
            ...state,
            upload: noUpload,
            modal:
              state.modal.kind === 'confirm-upload-cancel'
                ? { kind: 'artwork', positionId: state.modal.positionId }
                : state.modal,
          };
    case 'upload-progress':
      if (
        state.upload.kind !== 'reading' ||
        state.upload.token !== event.token ||
        state.upload.target !== event.target ||
        state.upload.phase === event.phase
      )
        return state;
      return { ...state, upload: { ...state.upload, phase: event.phase } };
    case 'upload-started':
      if (!isOpenUploadTarget(state, event.target)) return state;
      if (event.token <= state.uploadVersion) return state;
      return {
        ...state,
        uploadVersion: event.token,
        upload: {
          kind: 'reading',
          token: event.token,
          target: event.target,
          ...(event.fileName ? { fileName: event.fileName } : {}),
        },
      };
    case 'upload-succeeded': {
      if (
        state.upload.kind !== 'reading' ||
        state.upload.token !== event.token ||
        state.upload.target !== event.target ||
        !isOpenUploadTarget(state, event.target) ||
        !hasPrint(state, event.target)
      )
        return state;
      const artwork = { ...event.artwork };
      const applied = applyArtwork(
        {
          ...state,
          artworks: state.artworks.some((existing) => existing.id === artwork.id)
            ? state.artworks.map((existing) => (existing.id === artwork.id ? artwork : existing))
            : [...state.artworks, artwork],
          upload: noUpload,
        },
        event.target,
        artwork.id,
      );
      // Leaving was asked during this upload: keep that as the ordinary close decision.
      return state.modal.kind === 'confirm-upload-cancel' && state.modal.destination === 'customizer'
        ? { ...applied, modal: { kind: 'confirm-close' } }
        : applied;
    }
    case 'upload-failed':
      if (
        state.upload.kind !== 'reading' ||
        state.upload.token !== event.token ||
        state.upload.target !== event.target ||
        !isOpenUploadTarget(state, event.target)
      )
        return state;
      return {
        ...state,
        upload: {
          kind: 'failed',
          token: event.token,
          target: event.target,
          reason: event.reason,
          ...(event.retryAfterSeconds ? { retryAfterSeconds: event.retryAfterSeconds } : {}),
          ...(state.upload.fileName ? { fileName: state.upload.fileName } : {}),
        },
        modal:
          state.modal.kind === 'confirm-upload-cancel'
            ? { kind: 'artwork', positionId: state.modal.positionId }
            : state.modal,
      };
    case 'recovery-undone':
      return showOrderedColor(undoRecovery(state));
    case 'recovery-dismissed':
      return { ...state, recovery: noRecovery };
    case 'recovery-expired':
      return state.recovery.kind !== 'none' && state.recovery.token === event.token
        ? { ...state, recovery: noRecovery }
        : state;
  }
}

function enterStep(state: DesignerState, step: DesignerStep): DesignerState {
  if (step !== 2 || state.step === 2) return { ...state, step };
  const views = state.prints.flatMap(
    (print) => state.rules.positions.find((position) => position.id === print.id)?.view ?? [],
  );
  const view = views.includes(state.view) ? state.view : (views[0] ?? state.view);
  return showOrderedColor({ ...state, step, view });
}

function showOrderedColor(state: DesignerState): DesignerState {
  if (state.step !== 2) return state;
  const isOrdered = (color: ColorId) =>
    state.rules.sizeIds.some((size) => (state.quantities[`${color}:${size}`] ?? 0) > 0);
  const color = isOrdered(state.color) ? state.color : (state.colorRows.find(isOrdered) ?? state.color);
  return { ...state, color };
}

function hasUntouchedQuantities(state: DesignerState): boolean {
  return (
    quantitySignature(state.quantities) === quantitySignature(state.startingQuantities ?? {}) &&
    state.colorRows.length === 1 &&
    state.editing === null &&
    state.baseline === null
  );
}
function isUntouchedDesign(state: DesignerState): boolean {
  return (
    state.step === 0 &&
    state.prints.length === 0 &&
    hasUntouchedQuantities(state) &&
    state.modal.kind === 'closed' &&
    state.commit.kind === 'idle'
  );
}

export function hasStartingQuantities(state: DesignerState): boolean {
  return (
    state.baseline === null &&
    state.startingQuantities !== null &&
    state.colorRows.length === 1 &&
    quantitySignature(state.quantities) === quantitySignature(state.startingQuantities)
  );
}

function startFromProductPage(state: DesignerState, color = state.productPage?.color): DesignerState {
  const page = state.productPage;
  if (!page || !color || !state.rules.colorIds.includes(color)) return state;
  const quantities = isAvailableSize(state, color, page.size)
    ? { [`${color}:${page.size}`]: Math.min(page.quantity, state.rules.maxQuantity) }
    : {};
  return { ...selectColor({ ...state, quantities: {} }, color), quantities, startingQuantities: quantities };
}

function selectColor(state: DesignerState, color: ColorId): DesignerState {
  if (!state.rules.colorIds.includes(color)) return state;
  const quantity = Object.values(state.quantities).reduce<number>(
    (sum, value) => (isValidQuantity(value ?? 0, state.rules.maxQuantity) ? sum + (value ?? 0) : sum),
    0,
  );
  const hasInvalidQuantity = Object.values(state.quantities).some(
    (value) => !isValidQuantity(value ?? 0, state.rules.maxQuantity),
  );
  const colorRows =
    quantity === 0 && !hasInvalidQuantity
      ? [color]
      : state.colorRows.includes(color)
        ? state.colorRows
        : [...state.colorRows, color];
  return {
    ...state,
    color,
    colorRows,
    recovery: clearMatchingColorRecovery(state.recovery, color),
  };
}

export function hasUnappliedDraft(state: DesignerState): boolean {
  return state.requiresCartReview || hasDraftChanges(state);
}

export function hasDraftChanges(state: DesignerState): boolean {
  const saved = state.baseline;
  return saved
    ? JSON.stringify(state.prints) !== JSON.stringify(saved.prints) ||
        quantitySignature(state.quantities) !== quantitySignature(saved.quantities) ||
        productionSignature(state.productionChoices) !==
          productionSignature(
            Object.fromEntries((saved.options ?? []).map((option) => [option.optionId, option.valueId])),
          )
    : productionSignature(state.productionChoices) !== productionSignature(defaultProductionChoices(state.rules)) ||
        state.prints.length > 0 ||
        ![quantitySignature({}), quantitySignature(state.startingQuantities ?? {})].includes(
          quantitySignature(state.quantities),
        );
}

function asksBeforeClosing(state: DesignerState): boolean {
  return hasDraftChanges(state) && (!!state.editing || !!buildDraftDesign(state, 'draft'));
}

function defaultProductionChoices(rules: DesignerRules) {
  return Object.fromEntries(
    (rules.productionOptions ?? []).flatMap((option) => {
      const value = option.valueIds[0];
      return value ? [[option.id, value]] : [];
    }),
  );
}
function productionSignature(values: Record<string, string>) {
  return JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function quantitySignature(quantities: Quantities): string {
  return JSON.stringify(
    Object.entries(quantities)
      .filter(([, value]) => value !== undefined && value !== 0)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function productDesignEditRequiresConfirmation(state: DesignerState, designId: string): boolean {
  return hasDraftChanges(state) && designId !== state.editing;
}

function selectPosition(state: DesignerState, positionId: PositionId): DesignerState {
  const position = state.rules.positions.find((entry) => entry.id === positionId);
  if (!position) return state;
  return {
    ...state,
    active: positionId,
    expanded: positionId,
    view: position.view,
  };
}

function removePosition(state: DesignerState, positionId: PositionId): DesignerState {
  const removed = state.prints.find((print) => print.id === positionId);
  if (!removed) return state;
  const prints = state.prints.filter((print) => print.id !== positionId);
  const token = state.recoveryVersion + 1;
  const next = clearPositionUndo(
    {
      ...state,
      prints,
      recovery: {
        kind: 'removed-position',
        token,
        print: copyPrint(removed),
      },
      recoveryVersion: token,
    },
    positionId,
  );
  const first = prints[0];
  return first ? selectPosition(next, first.id) : { ...next, expanded: null };
}

function restorePosition(state: DesignerState): DesignerState {
  if (state.recovery.kind !== 'removed-position') return state;
  const print = state.recovery.print;
  if (state.prints.some((entry) => entry.id === print.id)) return { ...state, recovery: noRecovery };
  const selected = selectPosition({ ...state, prints: [...state.prints, copyPrint(print)] }, print.id);
  return setRecoveryMessage(selected, 'artwork-restored');
}

/** Stock and full-cart failures were about the old quantities. */
function withoutQuantityFailure(state: DesignerState): DesignerState {
  return state.commit.kind === 'failed' && isQuantityFailure(state.commit)
    ? { ...state, commit: { kind: 'idle' } }
    : state;
}

function removeColorRow(
  state: DesignerState,
  color: ColorId,
  name: string,
  nameSource?: 'generic-selection',
): DesignerState {
  if (!state.colorRows.includes(color) || state.colorRows.length < 2) return state;
  const index = state.colorRows.indexOf(color);
  const quantities = Object.fromEntries(
    Object.entries(state.quantities).filter(([key]) => key.startsWith(`${color}:`)),
  );
  const nextColor =
    state.color === color
      ? (state.colorRows.find((id) => id !== color) ?? state.rules.colorIds[0] ?? state.color)
      : state.color;
  const token = state.recoveryVersion + 1;
  return {
    ...state,
    color: nextColor,
    colorRows: state.colorRows.filter((id) => id !== color),
    quantities: Object.fromEntries(Object.entries(state.quantities).filter(([key]) => !key.startsWith(`${color}:`))),
    recovery: {
      kind: 'removed-color',
      token,
      color,
      colorName: name,
      ...(nameSource ? { colorNameSource: nameSource } : {}),
      index,
      quantities,
    },
    recoveryVersion: token,
  };
}

function restoreColorRow(state: DesignerState): DesignerState {
  if (state.recovery.kind !== 'removed-color') return state;
  const { color, index, quantities } = state.recovery;
  if (state.colorRows.includes(color)) return { ...state, recovery: noRecovery };
  const rows = [...state.colorRows];
  rows.splice(Math.max(0, Math.min(index, rows.length)), 0, color);
  const restored = {
    ...state,
    color,
    colorRows: rows,
    quantities: { ...state.quantities, ...quantities },
  };
  return setRecoveryMessage(restored, 'items-restored');
}

function undoRecovery(state: DesignerState): DesignerState {
  if (state.recovery.kind === 'removed-position') return restorePosition(state);
  if (state.recovery.kind === 'removed-color') return restoreColorRow(state);
  return state;
}

function commitPosition(state: DesignerState, nextPrint: Print): DesignerState {
  const current = state.prints.find((entry) => entry.id === nextPrint.id);
  if (
    !current ||
    current.method !== nextPrint.method ||
    current.artworkId !== nextPrint.artworkId ||
    !isAllowedPrint(state, nextPrint)
  )
    return state;
  const samePosition =
    current.position && nextPrint.position
      ? samePoint(current.position, nextPrint.position)
      : current.position === nextPrint.position;
  if (current.size === nextPrint.size && samePosition) return state;
  const prior: Pick<Print, 'size' | 'position'> = {
    size: current.size,
    position: current.position,
  };
  return {
    ...state,
    prints: state.prints.map((entry) => (entry.id === nextPrint.id ? copyPrint(nextPrint) : entry)),
    positionUndo: { ...state.positionUndo, [nextPrint.id]: prior },
  };
}

function undoPosition(state: DesignerState, positionId: PositionId): DesignerState {
  const previous = state.positionUndo[positionId];
  if (!previous || !hasPrint(state, positionId)) return state;
  return {
    ...state,
    prints: state.prints.map((print) => (print.id === positionId ? { ...print, ...previous } : print)),
    positionUndo: withoutPositionUndo(state.positionUndo, positionId),
  };
}

function clearPositionUndo(state: DesignerState, positionId: PositionId): DesignerState {
  if (state.positionUndo[positionId] === undefined) return state;
  return {
    ...state,
    positionUndo: withoutPositionUndo(state.positionUndo, positionId),
  };
}

function applyArtwork(state: DesignerState, positionId: PositionId, artworkId: string): DesignerState {
  if (!hasPrint(state, positionId)) return state;
  if (artworkId !== 'later' && !state.artworks.some((artwork) => artwork.id === artworkId)) return state;
  if (artworkId === 'later' && !state.rules.deferablePositions.includes(positionId)) return state;
  return {
    ...clearPositionUndo(
      {
        ...state,
        prints: state.prints.map((print) => {
          if (print.id !== positionId) return print;
          const updated: Print = { ...print, artworkId };
          if (artworkId === 'later') delete updated.position;
          return updated;
        }),
        recovery: noRecovery,
        modal: closedModal,
        upload: noUpload,
      },
      positionId,
    ),
  };
}

export function canCommitDesign(state: DesignerState): boolean {
  return (
    state.open &&
    !state.completion &&
    state.step === 2 &&
    state.modal.kind === 'closed' &&
    state.commit.kind !== 'pending' &&
    !(state.editing && !hasUnappliedDraft(state)) &&
    state.prints.length > 0 &&
    isCartQuantityValid(state) &&
    isProductionChoicesValid(state) &&
    state.prints.every(
      (print) =>
        isAllowedPrint(state, print) &&
        ((print.artworkId === 'later' && state.rules.deferablePositions.includes(print.id)) ||
          state.artworks.some((artwork) => artwork.id === print.artworkId)),
    )
  );
}
function copyDesign(design: Design): Design {
  return {
    id: design.id,
    prints: design.prints.map(copyPrint),
    ...(design.options ? { options: design.options.map((option) => ({ ...option })) } : {}),
    quantities: { ...design.quantities },
    ...(design.variants ? { variants: design.variants.map((variant) => ({ ...variant })) } : {}),
  };
}

function loadCartDesign(state: DesignerState, design: Design): DesignerState {
  const colorRows = state.rules.colorIds.filter((color) =>
    state.rules.sizeIds.some((size) => (design.quantities[`${color}:${size}`] ?? 0) > 0),
  );
  const firstColor = colorRows[0];
  const initial: DesignerState = {
    ...state,
    step: 0,
    prints: design.prints.map(copyPrint),
    quantities: { ...design.quantities },
    productionChoices: Object.fromEntries((design.options ?? []).map((option) => [option.optionId, option.valueId])),
    colorRows: colorRows.length ? colorRows : [state.color],
    editing: design.id,
    baseline: copyDesign(design),
    commit: { kind: 'idle' },
    completion: null,
    positionUndo: {},
    attemptedStep: null,
    recovery: noRecovery,
    modal: closedModal,
    upload: noUpload,
  };
  const selectedColor = firstColor ? { ...initial, color: firstColor } : initial;
  const firstPrint = design.prints[0];
  return firstPrint ? selectPosition(selectedColor, firstPrint.id) : selectedColor;
}

/** Quantities the buyer never edited follow the cart, so a later Update cart can't revert it. */
function observeCartLine(state: DesignerState, design: Design): DesignerState {
  if (!state.baseline || design.id !== state.editing) return state;
  const untouched = quantitySignature(state.quantities) === quantitySignature(state.baseline.quantities);
  const quantities = untouched ? { ...design.quantities } : state.quantities;
  const added = state.rules.colorIds.filter(
    (color) =>
      !state.colorRows.includes(color) && state.rules.sizeIds.some((size) => (quantities[`${color}:${size}`] ?? 0) > 0),
  );
  return showOrderedColor({
    ...state,
    quantities,
    colorRows: [...state.colorRows, ...added],
    baseline: copyDesign(design),
  });
}

function requestProductDesignEdit(state: DesignerState, design: Design): DesignerState {
  const designId = design.id;
  if (state.open) return state;
  if (productDesignEditRequiresConfirmation(state, designId)) {
    return { ...state, modal: { kind: 'switch-design', design: copyDesign(design) } };
  }
  if (hasUnappliedDraft(state) && designId === state.editing) {
    return {
      ...state,
      open: true,
      completion: null,
      modal: closedModal,
    };
  }
  return loadCartDesign({ ...state, open: true, modal: closedModal }, design);
}

function confirmProductDesignSwitch(state: DesignerState): DesignerState {
  if (state.modal.kind !== 'switch-design') return state;
  return loadCartDesign({ ...state, open: true, modal: closedModal }, state.modal.design);
}

function startNewDesign(state: DesignerState): DesignerState {
  return startFromProductPage({
    ...state,
    step: 0,
    prints: [],
    quantities: {},
    startingQuantities: null,
    productionChoices: defaultProductionChoices(state.rules),
    colorRows: [state.color],
    editing: null,
    baseline: null,
    requiresCartReview: false,
    commit: { kind: 'idle' },
    completion: null,
    expanded: null,
    positionUndo: {},
    attemptedStep: null,
    recovery: noRecovery,
    modal: closedModal,
    upload: noUpload,
  });
}

function beginUploadFailure(
  state: DesignerState,
  token: number,
  target: PositionId,
  reason: UploadFailureReason,
  fileName?: string,
): DesignerState {
  if (!isOpenUploadTarget(state, target) || token <= state.uploadVersion) return state;
  return {
    ...state,
    uploadVersion: token,
    upload: { kind: 'failed', token, target, reason, ...(fileName ? { fileName } : {}) },
  };
}

function isOpenUploadTarget(state: DesignerState, target: PositionId): boolean {
  return (
    (state.modal.kind === 'artwork' || state.modal.kind === 'confirm-upload-cancel') &&
    state.modal.positionId === target
  );
}

function setRecoveryMessage(
  state: DesignerState,
  reason: Extract<RecoveryState, { kind: 'message' }>['reason'],
): DesignerState {
  const token = state.recoveryVersion + 1;
  return {
    ...state,
    recovery: { kind: 'message', token, reason },
    recoveryVersion: token,
  };
}

function clearMatchingColorRecovery(recovery: RecoveryState, color: ColorId): RecoveryState {
  return recovery.kind === 'removed-color' && recovery.color === color ? noRecovery : recovery;
}

function clearMatchingPositionRecovery(recovery: RecoveryState, positionId: PositionId): RecoveryState {
  return recovery.kind === 'removed-position' && recovery.print.id === positionId ? noRecovery : recovery;
}

function isAvailableSize(state: DesignerState, color: ColorId, size: string): boolean {
  if (!state.rules.colorIds.includes(color) || !state.rules.sizeIds.includes(size)) return false;
  if (state.rules.variantMatrix !== undefined) {
    const cells = state.rules.variantMatrix.filter((cell) => cell.rowId === color && cell.columnId === size);
    return cells.length === 1 && cells[0]?.available === true;
  }
  return state.rules.availableSizes[color]?.includes(size) ?? false;
}

function isAllowedPrint(state: Pick<DesignerState, 'rules'>, print: Print): boolean {
  const position = state.rules.positions.find((entry) => entry.id === print.id);
  return typeof position?.methodSizePrices[print.method]?.[print.size] === 'number';
}

function selectPrintSize(state: DesignerState, positionId: PositionId, size: number): DesignerState {
  const current = state.prints.find((print) => print.id === positionId);
  if (!current || !isAllowedPrint(state, { ...current, size })) return state;
  return replacePrint(state, positionId, { ...current, size });
}

function selectPrintMethod(state: DesignerState, positionId: PositionId, method: string): DesignerState {
  const current = state.prints.find((print) => print.id === positionId);
  const position = state.rules.positions.find((entry) => entry.id === positionId);
  if (!current || !position || !position.methodIds.includes(method)) return state;
  const currentSize = { ...current, method };
  if (isAllowedPrint(state, currentSize)) return replacePrint(state, positionId, currentSize);
  const nextSize = position.dimensions.findIndex((_, index) =>
    isAllowedPrint(state, { ...current, size: index, method }),
  );
  return nextSize < 0 ? state : replacePrint(state, positionId, { ...current, method, size: nextSize });
}

function replacePrint(state: DesignerState, positionId: PositionId, nextPrint: Print): DesignerState {
  return {
    ...state,
    prints: state.prints.map((print) => (print.id === positionId ? copyPrint(nextPrint) : print)),
  };
}

export function isProductionChoicesValid(state: DesignerState): boolean {
  const definitions = state.rules.productionOptions ?? [];
  return (
    Object.keys(state.productionChoices).length === definitions.length &&
    definitions.every((option) => option.valueIds.includes(state.productionChoices[option.id] ?? ''))
  );
}
function isCartQuantityValid(state: DesignerState): boolean {
  const { colorIds, sizeIds, variantMatrix, maxQuantity } = state.rules;
  const availability = new Map<string, boolean>();
  if (variantMatrix === undefined) {
    for (const color of state.colorRows) {
      for (const size of sizeIds) {
        if (isAvailableSize(state, color, size)) availability.set(`${color}:${size}`, true);
      }
    }
  } else {
    const rows = new Set(state.colorRows.filter((color) => colorIds.includes(color)));
    const sizes = new Set(sizeIds);
    const variantIds = new Set<string>();
    for (const { rowId, columnId, variantId, available } of variantMatrix) {
      if (!variantId || variantIds.has(variantId)) return false;
      variantIds.add(variantId);
      if (!rows.has(rowId) || !sizes.has(columnId)) continue;
      const key = `${rowId}:${columnId}`;
      availability.set(key, !availability.has(key) && available === true);
    }
  }
  let hasQuantity = false;
  for (const [key, value] of Object.entries(state.quantities)) {
    const quantity = value ?? 0;
    if (!isValidQuantity(quantity, maxQuantity)) return false;
    if (quantity === 0) continue;
    if (!availability.get(key)) return false;
    hasQuantity = true;
  }
  return hasQuantity;
}

export function buildCommitDesign(state: DesignerState, id: string): Design | null {
  if (!id || !canCommitDesign(state)) return null;
  const variants = state.rules.variantMatrix?.flatMap((cell) => {
    const quantity = state.quantities[`${cell.rowId}:${cell.columnId}`] ?? 0;
    return cell.available && quantity > 0 ? [{ variantId: cell.variantId, quantity }] : [];
  });
  return {
    id,
    prints: state.prints.map(copyPrint),
    quantities: { ...state.quantities },
    ...(variants === undefined ? {} : { variants }),
    ...(Object.keys(state.productionChoices).length
      ? {
          options: (state.rules.productionOptions ?? []).map((option) => ({
            optionId: option.id,
            valueId: state.productionChoices[option.id]!,
          })),
        }
      : {}),
  };
}

/** For the saved draft only: `buildCommitDesign` decides purchase readiness. */
export function buildDraftDesign(state: DesignerState, id: string): Design | null {
  if (!id || !isProductionChoicesValid(state)) return null;
  const prints = state.prints.filter(
    (print) =>
      isAllowedPrint(state, print) &&
      ((print.artworkId === 'later' && state.rules.deferablePositions.includes(print.id)) ||
        state.artworks.some((artwork) => artwork.id === print.artworkId)),
  );
  if (!prints.length) return null;
  // Sold-out sizes stay: one may be back when the buyer continues.
  const known = new Set(state.colorRows.flatMap((color) => state.rules.sizeIds.map((size) => `${color}:${size}`)));
  const quantities = Object.fromEntries(
    Object.entries(state.quantities).filter(
      ([key, value]) => known.has(key) && isValidQuantity(value ?? 0, state.rules.maxQuantity),
    ),
  );
  const variants = state.rules.variantMatrix?.flatMap((cell) => {
    const key = `${cell.rowId}:${cell.columnId}`;
    const quantity = quantities[key] ?? 0;
    return quantity > 0 ? [{ variantId: cell.variantId, quantity }] : [];
  });
  return {
    id,
    prints: prints.map(copyPrint),
    quantities,
    ...(variants === undefined ? {} : { variants }),
    ...(Object.keys(state.productionChoices).length
      ? {
          options: (state.rules.productionOptions ?? []).map((option) => ({
            optionId: option.id,
            valueId: state.productionChoices[option.id]!,
          })),
        }
      : {}),
  };
}

function hasPrint(state: DesignerState, positionId: PositionId): boolean {
  return state.prints.some((print) => print.id === positionId);
}

function withoutPositionUndo(
  positionUndo: DesignerState['positionUndo'],
  positionId: PositionId,
): DesignerState['positionUndo'] {
  const next = { ...positionUndo };
  delete next[positionId];
  return next;
}

function copyPrint(print: Print): Print {
  return { ...print, position: copyPoint(print.position) };
}

function copyPoint(point: PercentPoint | undefined): PercentPoint | undefined {
  return point ? { x: point.x, y: point.y } : undefined;
}
