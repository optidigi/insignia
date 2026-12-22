import { priceIn } from '../methods/method-workflow-prices.mts';
import { variantPhotoCoverageIssues } from '../placement/placement-variant-photos.mts';
import {
  type PlacementProduct,
  type PlacementValidationError,
  placementHasPrice,
  validatePlacementProduct,
} from '../placement/placement-workflow-model.mts';

export type PlacementPublicationIssue = {
  key: string;
  reason: PlacementPublicationReason;
  viewId?: string;
  placementId?: string;
  groupKey?: string;
};

/**
 * The draft, published setup and revision the product editor shows. The production
 * container builds it from the merchant draft; the local preview reads it from tab storage.
 */
export type PlacementPublicationState = {
  version: 1;
  draft: PlacementProduct;
  published: PlacementProduct | null;
  revision: number;
};

/** What a publication port reports back to the product editor after one publish attempt. */
export type PlacementPublishResult =
  | { status: 'published'; state: PlacementPublicationState }
  | { status: 'invalid'; issues: PlacementPublicationIssue[] }
  | { status: 'conflict'; currentRevision: number }
  | { status: 'storage-error'; reason: 'unavailable' | 'malformed-state' | 'write-failed' };

export type PlacementPublicationReason =
  | PlacementValidationError
  | 'capacity-exceeded'
  | 'method-review-required'
  | 'image-required'
  | 'alignment-review'
  | 'movement-area-required'
  | 'price-required'
  | 'variant-image-required'
  | 'variant-alignment-review'
  | 'image-loading'
  | 'image-unavailable'
  | 'invalid-schema';

const dimensionsAreNotPublicationFields = /\.(?:widthCm|heightCm)$/;

function contextualIssue(
  product: PlacementProduct,
  key: string,
  reason: PlacementPublicationReason,
): PlacementPublicationIssue {
  for (const view of product.views) {
    const viewPrefix = `views.${view.id}`;
    if (key !== viewPrefix && !key.startsWith(`${viewPrefix}.`)) continue;
    for (const placement of view.placements) {
      const placementPrefix = `${viewPrefix}.placements.${placement.id}`;
      if (key === placementPrefix || key.startsWith(`${placementPrefix}.`)) {
        return { key, reason, viewId: view.id, placementId: placement.id };
      }
    }
    return { key, reason, viewId: view.id };
  }
  return { key, reason };
}

/** Return all actionable issues that block the local preview from being published. */
export function placementPublicationIssues(product: PlacementProduct, currency: string): PlacementPublicationIssue[] {
  const issues: PlacementPublicationIssue[] = [];
  const isPrice = priceIn(currency);
  for (const [key, reason] of Object.entries(validatePlacementProduct(product, isPrice))) {
    if (key.endsWith('.unavailable') || dimensionsAreNotPublicationFields.test(key)) continue;
    issues.push(contextualIssue(product, key, reason as PlacementValidationError));
  }

  for (const view of product.views) {
    if (!view.imageUrl.trim()) {
      issues.push(contextualIssue(product, `views.${view.id}.imageUrl`, 'image-required'));
    }
    if (view.needsAlignmentReview) {
      issues.push(contextualIssue(product, `views.${view.id}.alignment`, 'alignment-review'));
    }
    for (const placement of view.placements) {
      if (placement.customPlacementAllowed && !placement.movementRect) {
        const key = `views.${view.id}.placements.${placement.id}.movementRect`;
        issues.push(contextualIssue(product, key, 'movement-area-required'));
      }
      // Without a method or size, that problem is listed and there is nothing to price yet.
      if (placement.methodIds.length && placement.sizes.length && !placementHasPrice(product, placement, isPrice)) {
        const key = `views.${view.id}.placements.${placement.id}.prices`;
        issues.push(contextualIssue(product, key, 'price-required'));
      }
    }
  }

  for (const issue of variantPhotoCoverageIssues(product))
    issues.push({
      key: `variantPhotos.${issue.viewId}.${issue.groupKey}`,
      reason: issue.kind === 'missing-image' ? 'variant-image-required' : 'variant-alignment-review',
      viewId: issue.viewId,
      groupKey: issue.groupKey,
    });
  return issues;
}

/** Something that was right and no longer is, unlike a step the merchant hasn't reached yet. */
const brokenReasons: ReadonlySet<PlacementPublicationReason> = new Set([
  'method-review-required',
  'method-unavailable',
  'movement-area-invalid',
  'image-unavailable',
]);

export type OutlineIssue = { issue: PlacementPublicationIssue; broken: boolean };

/**
 * What the outline says at each view and placement, by its ID: its first publish problem, and one that broke before a
 * step not taken yet. A view without placements already says so there, and the photo panel shows the problems of
 * appearances. Alignment is only broken where shoppers see the view: in a new or copied one it was never checked.
 */
export function outlineIssues(
  product: PlacementProduct,
  issues: readonly PlacementPublicationIssue[],
  liveViewIds?: ReadonlySet<string>,
): ReadonlyMap<string, OutlineIssue> {
  const found = new Map<string, OutlineIssue>();
  for (const issue of issues) {
    if (issue.groupKey || issue.key.endsWith('.placements')) continue;
    const { viewId, placementId, reason } = issue;
    const broken =
      brokenReasons.has(reason) || (reason === 'alignment-review' && !!viewId && !!liveViewIds?.has(viewId));
    // A deleted method is one problem of the product, shown at each placement that offers it.
    const ids =
      reason === 'method-review-required'
        ? product.views.flatMap((view) =>
            view.placements
              .filter(({ methodIds }) => methodIds.some((id) => issue.key === `methods.${id}.review`))
              .map(({ id }) => id),
          )
        : [placementId ?? viewId ?? ''];
    for (const id of ids) if (!found.has(id) || (broken && !found.get(id)?.broken)) found.set(id, { issue, broken });
  }
  return found;
}
