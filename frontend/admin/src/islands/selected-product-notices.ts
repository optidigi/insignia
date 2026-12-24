/** What the product editor says: notices, setup problems and publish issues as merchant-facing text. */
import type { CustomerPreviewFailure } from '../placement/placement-customer-preview.mts';
import { getVariantPhotoGroups } from '../placement/placement-variant-photos.mts';
import type { PlacementProduct, PlacementValidationError } from '../placement/placement-workflow-model.mts';
import type { useAdminLocale } from '../shared/admin-i18n.js';
import { publishIssueStep } from './publish-issue-step.ts';
import type {
  OutlineProblem,
  PlacementPublicationIssue,
  PlacementPublicationReason,
} from './selected-product-publication.ts';

export type PlacementIssueReason = PlacementPublicationReason | PlacementValidationError | 'geometry-input-required';
type Translate = ReturnType<typeof useAdminLocale>['t'];
export type PlacementNotice =
  | {
      kind: 'message';
      reason:
        | 'image-assigned'
        | 'image-changed'
        | 'areas-outside-image'
        | 'placement-duplicated'
        | 'view-duplicated'
        | 'order-updated'
        | 'movement-edit-before-selection'
        | 'movement-edit-before-save'
        | 'movement-edit-before-publish'
        | 'movement-edit-before-preview'
        | 'shared-image-required'
        | 'copy-validation-failed'
        | 'geometry-input-before-selection'
        | 'geometry-input-required'
        | 'invalid-setup'
        | 'draft-changed'
        | 'storage-save-failed'
        | 'draft-saved'
        | 'publish-succeeded'
        | 'publish-succeeded-not-active'
        | 'publish-failed'
        | 'changes-discarded'
        | 'position-reverted'
        | 'placement-copied';
    }
  | { kind: 'item-edge'; itemKind: 'view' | 'placement'; edge: 'first' | 'last' }
  | { kind: 'item-moved'; itemKind: 'view' | 'placement'; direction: 'up' | 'down' }
  | { kind: 'item-removed'; itemKind: 'view' | 'placement' }
  | { kind: 'publication-issue'; issue: PlacementPublicationIssue }
  | { kind: 'customer-preview-failed'; reason: CustomerPreviewFailure }
  | null;

export function placementIssueProblem(reason: PlacementIssueReason, t: Translate): string {
  switch (reason) {
    case 'capacity-exceeded':
      return t('editor:placementWorkflowPreview.realCapacityExceeded');
    case 'method-review-required':
      return t('editor:placementWorkflowPreview.realReviewMethods');
    case 'product-name-required':
      return t('editor:placementValidation.errors.productNameRequired');
    case 'method-name-required':
      return t('editor:placementValidation.errors.methodNameRequired');
    case 'method-ids-not-unique':
      return t('editor:placementValidation.errors.methodIdsNotUnique');
    case 'fixed-price-invalid':
      return t('editor:placementValidation.errors.fixedPriceInvalid');
    case 'view-required':
      return t('editor:placementValidation.errors.viewRequired');
    case 'view-name-required':
      return t('editor:placementValidation.errors.viewNameRequired');
    case 'placement-required':
      return t('editor:placementValidation.errors.placementRequired');
    case 'placement-name-required':
      return t('editor:placementValidation.errors.placementNameRequired');
    case 'artwork-area-invalid':
      return t('editor:placementValidation.errors.artworkAreaInvalid');
    case 'movement-area-invalid':
      return t('editor:canvas.drawFeedback.movement-must-contain-artwork');
    case 'method-required':
      return t('editor:placementValidation.errors.methodRequired');
    case 'method-unavailable':
      return t('editor:placementValidation.errors.methodUnavailable');
    case 'size-required':
      return t('editor:placementValidation.errors.sizeRequired');
    case 'physical-width-invalid':
      return t('editor:placementValidation.errors.physicalWidthInvalid');
    case 'physical-height-invalid':
      return t('editor:placementValidation.errors.physicalHeightInvalid');
    case 'physical-dimensions-required':
      return t('editor:placementValidation.errors.physicalDimensionsRequired');
    case 'size-name-required':
      return t('editor:placementValidation.errors.sizeNameRequired');
    case 'size-factor-invalid':
      return t('editor:placementValidation.errors.sizeFactorInvalid');
    case 'size-unavailable':
      return t('editor:placementValidation.errors.sizeUnavailable');
    case 'price-invalid':
      return t('editor:placementValidation.errors.priceInvalid');
    case 'image-required':
      return t('editor:placementValidation.errors.imageRequired');
    case 'alignment-review':
      return t('editor:placementValidation.errors.alignmentReview');
    case 'movement-area-required':
      return t('editor:placementValidation.errors.movementAreaRequired');
    case 'price-required':
      return t('editor:placementValidation.errors.priceRequired');
    case 'invalid-schema':
      return t('editor:placementValidation.errors.invalidSchema');
    case 'geometry-input-required':
      return t('editor:placementValidation.errors.geometryInputRequired');
    case 'variant-image-required':
      return t('editor:placementValidation.errors.variantImageRequiredGeneric');
    case 'variant-alignment-review':
      return t('editor:placementValidation.errors.variantAlignmentReviewGeneric');
    case 'image-loading':
      return t('editor:placementValidation.errors.imageLoadingGeneric');
    case 'image-unavailable':
      return t('editor:placementValidation.errors.imageUnavailableGeneric');
  }
}

/** The merchant's own names of the view and the photo group an issue is about. */
export function issueNames(
  { viewId, groupKey }: Pick<PlacementPublicationIssue, 'viewId' | 'groupKey'>,
  product: PlacementProduct,
  t: Translate,
): { viewName: string; groupName: string } {
  const view = viewId ? product.views.find((candidate) => candidate.id === viewId) : undefined;
  const group = groupKey ? getVariantPhotoGroups(product).find(({ key }) => key === groupKey) : undefined;
  return {
    viewName: view?.name.trim() || t('editor:placementWorkflowPreview.unnamedView'),
    groupName: group?.label ?? t('editor:placementWorkflowPreview.variantGroupFallback'),
  };
}

export function publicationIssueText(
  issue: PlacementPublicationIssue,
  product: PlacementProduct,
  t: Translate,
): string {
  const view = issue.viewId ? product.views.find((candidate) => candidate.id === issue.viewId) : undefined;
  const { viewName, groupName } = issueNames(issue, product, t);
  if (issue.groupKey && issue.viewId) {
    const key =
      issue.reason === 'variant-image-required'
        ? 'editor:placementValidation.errors.variantImageRequired'
        : issue.reason === 'variant-alignment-review'
          ? 'editor:placementValidation.errors.variantAlignmentReview'
          : issue.reason === 'image-loading'
            ? 'editor:placementValidation.errors.imageLoading'
            : 'editor:placementValidation.errors.imageUnavailable';
    return t(key, { groupName, viewName });
  }
  const problem = placementIssueProblem(issue.reason, t);
  if (issue.viewId && issue.placementId) {
    const placementName =
      view?.placements.find((candidate) => candidate.id === issue.placementId)?.name.trim() ||
      t('editor:placementWorkflowPreview.unnamedPlacement');
    return t('editor:placementValidation.context.placement', { viewName, placementName, problem });
  }
  return issue.viewId ? t('editor:placementValidation.context.view', { viewName, problem }) : problem;
}

export function customerPreviewProblem(reason: CustomerPreviewFailure, t: Translate): string {
  switch (reason) {
    case 'appearance-unavailable':
      return t('editor:placementWorkflowPreview.customerPreview.appearanceUnavailable');
    case 'assigned-images-required':
      return t('editor:placementWorkflowPreview.customerPreview.assignedImagesRequired');
    case 'draft-invalid':
      return t('editor:placementWorkflowPreview.customerPreview.draftInvalid');
    case 'product-name-required':
      return t('editor:placementWorkflowPreview.customerPreview.productNameRequired');
    case 'view-required':
      return t('editor:placementWorkflowPreview.customerPreview.viewRequired');
    case 'product-image-required':
      return t('editor:placementWorkflowPreview.customerPreview.productImageRequired');
    case 'images-for-placement-views-required':
      return t('editor:placementWorkflowPreview.customerPreview.imagesForPlacementViewsRequired');
    case 'areas-outside-image':
      return t('editor:placementValidation.errors.variantAlignmentReviewGeneric');
    case 'view-name-required':
      return t('editor:placementWorkflowPreview.customerPreview.viewNameRequired');
    case 'priced-placement-required':
      return t('editor:placementWorkflowPreview.customerPreview.pricedPlacementRequired');
    case 'placement-limit-exceeded':
      return t('editor:placementWorkflowPreview.customerPreview.placementLimitExceeded');
    case 'draft-load-failed':
      return t('editor:placementWorkflowPreview.customerPreview.draftLoadFailed');
    case 'preview-open-failed':
      return t('editor:placementWorkflowPreview.customerPreview.previewOpenFailed');
    case 'theme-off':
      return t('editor:placementWorkflowPreview.customerPreview.themeOff');
    case 'no-store-page':
      return t('editor:placementWorkflowPreview.customerPreview.noStorePage');
    case 'preview-not-started':
      return t('editor:placementWorkflowPreview.customerPreview.previewNotStarted');
  }
}

export function placementNoticeText(
  notice: PlacementNotice,
  product: PlacementProduct,
  t: Translate,
  production = false,
): string {
  if (!notice) return '';
  if (notice.kind === 'publication-issue') return publicationIssueText(notice.issue, product, t);
  if (notice.kind === 'customer-preview-failed') return customerPreviewProblem(notice.reason, t);
  if (notice.kind === 'item-edge') {
    if (notice.itemKind === 'view' && notice.edge === 'first')
      return t('editor:placementWorkflowPreview.notices.viewAlreadyFirst');
    if (notice.itemKind === 'view') return t('editor:placementWorkflowPreview.notices.viewAlreadyLast');
    if (notice.edge === 'first') return t('editor:placementWorkflowPreview.notices.placementAlreadyFirst');
    return t('editor:placementWorkflowPreview.notices.placementAlreadyLast');
  }
  if (notice.kind === 'item-moved') {
    if (notice.itemKind === 'view' && notice.direction === 'up')
      return t('editor:placementWorkflowPreview.notices.viewMovedUp');
    if (notice.itemKind === 'view') return t('editor:placementWorkflowPreview.notices.viewMovedDown');
    if (notice.direction === 'up') return t('editor:placementWorkflowPreview.notices.placementMovedUp');
    return t('editor:placementWorkflowPreview.notices.placementMovedDown');
  }
  if (notice.kind === 'item-removed')
    return notice.itemKind === 'view'
      ? t('editor:placementWorkflowPreview.notices.viewRemoved')
      : t('editor:placementWorkflowPreview.notices.placementRemoved');
  if (notice.kind !== 'message') return '';
  switch (notice.reason) {
    case 'image-assigned':
      return t('editor:placementWorkflowPreview.notices.imageAssigned');
    case 'image-changed':
      return t('editor:placementWorkflowPreview.notices.imageChanged');
    case 'areas-outside-image':
      return t('editor:placementWorkflowPreview.notices.areasOutsideImage');
    case 'placement-duplicated':
      return t('editor:placementWorkflowPreview.notices.placementDuplicated');
    case 'view-duplicated':
      return t('editor:placementWorkflowPreview.notices.viewDuplicated');
    case 'order-updated':
      return t('editor:placementWorkflowPreview.notices.orderUpdated');
    case 'movement-edit-before-selection':
      return t('editor:placementWorkflowPreview.notices.movementEditBeforeSelection');
    case 'movement-edit-before-save':
      return t('editor:placementWorkflowPreview.notices.movementEditBeforeSave');
    case 'movement-edit-before-publish':
      return t('editor:placementWorkflowPreview.notices.movementEditBeforePublish');
    case 'movement-edit-before-preview':
      return t('editor:placementWorkflowPreview.notices.movementEditBeforePreview');
    case 'shared-image-required':
      return t('editor:placementWorkflowPreview.notices.sharedImageRequired');
    case 'copy-validation-failed':
      return t('editor:placementWorkflowPreview.notices.copyValidationFailed');
    case 'geometry-input-before-selection':
      return t('editor:placementWorkflowPreview.notices.geometryInputBeforeSelection');
    case 'geometry-input-required':
      return t('editor:placementWorkflowPreview.notices.geometryInputRequired');
    case 'invalid-setup':
      return t('editor:placementWorkflowPreview.notices.invalidSetup');
    case 'draft-changed':
      return t('editor:placementWorkflowPreview.realDraftChanged');
    case 'storage-save-failed':
      return t('editor:placementWorkflowPreview.notices.storageSaveFailed');
    case 'draft-saved':
      return t(
        production
          ? 'editor:placementWorkflowPreview.realDraftSaved'
          : 'editor:placementWorkflowPreview.notices.draftSaved',
      );
    case 'publish-failed':
      return t('editor:placementWorkflowPreview.realPublicationFailed');
    case 'publish-succeeded':
      return t(
        production
          ? 'editor:placementWorkflowPreview.publishedLive'
          : 'editor:placementWorkflowPreview.notices.publishSucceeded',
      );
    case 'publish-succeeded-not-active':
      return t('editor:placementWorkflowPreview.publishedNotActive');
    case 'changes-discarded':
      return t('editor:placementWorkflowPreview.notices.changesDiscarded');
    case 'position-reverted':
      return t('editor:placementWorkflowPreview.notices.positionReverted');
    case 'placement-copied':
      return t('editor:placementWorkflowPreview.notices.placementCopied');
  }
}

/** What to do about a publish issue, in a few words: the button that opens its setting, and the mark in the outline. */
export function publicationIssueAction(issue: PlacementPublicationIssue, t: Translate): string {
  const { key } = issue;
  const step = publishIssueStep(issue);
  if (step === 'choose-variant-image') return t('editor:placementWorkflowPreview.publicationActions.chooseImage');
  if (step === 'check-variant-alignment')
    return t('editor:placementWorkflowPreview.publicationActions.reviewAlignment');
  if (key.endsWith('.review')) return t('editor:placementWorkflowPreview.realReviewMethods');
  if (key.endsWith('.placements')) return t('editor:placementWorkflowPreview.publicationActions.addPlacement');
  if (key.endsWith('.imageUrl')) return t('editor:placementWorkflowPreview.publicationActions.chooseImage');
  if (key.endsWith('.alignment')) return t('editor:placementWorkflowPreview.publicationActions.reviewAlignment');
  if (key.endsWith('.movementRect')) return t('editor:placementWorkflowPreview.publicationActions.setMovementArea');
  if (key.endsWith('.prices')) return t('editor:placementWorkflowPreview.publicationActions.addPrice');
  if (key.includes('.prices.')) return t('editor:placementWorkflowPreview.publicationActions.reviewPrices');
  if (key.endsWith('.methods'))
    return t(
      issue.reason === 'method-required'
        ? 'editor:placementWorkflowPreview.publicationActions.chooseMethods'
        : 'editor:placementWorkflowPreview.publicationActions.manageMethods',
    );
  if (key.endsWith('.sizes')) return t('editor:placementWorkflowPreview.publicationActions.addSize');
  if (key.includes('.sizes.'))
    return t(
      key.endsWith('.name')
        ? 'editor:placementWorkflowPreview.publicationActions.editSizeName'
        : key.endsWith('.widthPercent') || key.endsWith('.heightPercent')
          ? 'editor:placementWorkflowPreview.publicationActions.editSizeFactor'
          : 'editor:placementWorkflowPreview.publicationActions.reviewSize',
    );
  if (key.startsWith('methods.')) return t('editor:placementWorkflowPreview.publicationActions.reviewMethod');
  if (key.endsWith('.rect')) return t('editor:placementWorkflowPreview.publicationActions.reviewArtworkArea');
  if (key.endsWith('.name'))
    return t(
      issue.placementId
        ? 'editor:placementWorkflowPreview.publicationActions.editPlacementName'
        : 'editor:placementWorkflowPreview.publicationActions.editViewName',
    );
  if (key === 'title') return t('editor:placementWorkflowPreview.publicationActions.reviewProductName');
  return t(
    issue.placementId
      ? 'editor:placementWorkflowPreview.publicationActions.reviewPlacement'
      : issue.viewId
        ? 'editor:placementWorkflowPreview.publicationActions.reviewView'
        : 'editor:placementWorkflowPreview.publicationActions.reviewSetup',
  );
}

/** The words of one problem at the mark in the outline: what to do, or for something broken what is wrong. */
export function outlineProblemText(problem: OutlineProblem, t: Translate, locale: string): string {
  if (problem.kind === 'issue') {
    if (problem.broken)
      switch (problem.issue.reason) {
        case 'image-unavailable':
          return t('editor:placementWorkflowPreview.outlineProblems.imageMissing');
        case 'method-review-required':
          return t('editor:placementWorkflowPreview.outlineProblems.methodDeleted');
        case 'method-unavailable':
          return t('editor:placementWorkflowPreview.outlineProblems.methodUnavailable');
        case 'movement-area-invalid':
          return t('editor:placementWorkflowPreview.outlineProblems.movementAreaDoesNotFit');
        case 'alignment-review':
          return t('editor:placementWorkflowPreview.outlineProblems.alignmentNotChecked');
      }
    return publicationIssueAction(problem.issue, t);
  }
  const values = { count: problem.count, formattedCount: new Intl.NumberFormat(locale).format(problem.count) };
  if (problem.kind === 'placements')
    return problem.broken
      ? t('editor:placementWorkflowPreview.outlineProblems.placementsBroken', values)
      : t('editor:placementWorkflowPreview.outlineProblems.placementsToFinish', values);
  if (problem.state === 'missing') return t('editor:placementWorkflowPreview.outlineProblems.photosMissing', values);
  if (problem.state === 'check') return t('editor:placementWorkflowPreview.outlineProblems.photosToCheck', values);
  return t('editor:placementWorkflowPreview.outlineProblems.photosToAdd', values);
}
