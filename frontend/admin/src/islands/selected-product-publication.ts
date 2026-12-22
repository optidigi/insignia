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
  'alignment-review',
  'image-unavailable',
]);

export type OutlineIssue = { issue: PlacementPublicationIssue; broken: boolean };

/**
 * The first publish problem of each view and placement, by its ID, for the outline. A view without placements already
 * says so there, and the photo panel shows the problems of appearances.
 */
export function outlineIssues(
  product: PlacementProduct,
  currency: string,
  { removedPhotoIds, deletedMethodIds }: { removedPhotoIds?: ReadonlySet<string>; deletedMethodIds: readonly string[] },
): ReadonlyMap<string, OutlineIssue> {
  const removedUrls = new Set(product.images.filter(({ id }) => removedPhotoIds?.has(id)).map(({ url }) => url));
  const problems: PlacementPublicationIssue[] = [
    ...product.views.flatMap((view): PlacementPublicationIssue[] => [
      ...(removedUrls.has(view.imageUrl)
        ? [{ key: `views.${view.id}.imageUrl`, reason: 'image-unavailable' as const, viewId: view.id }]
        : []),
      ...view.placements.flatMap((placement) =>
        deletedMethodIds
          .filter((id) => placement.methodIds.includes(id))
          .map((id) => ({
            key: `methods.${id}`,
            reason: 'method-review-required' as const,
            viewId: view.id,
            placementId: placement.id,
          })),
      ),
    ]),
    ...placementPublicationIssues(product, currency),
  ];
  const first = new Map<string, OutlineIssue>();
  for (const issue of problems) {
    const id = issue.placementId ?? issue.viewId;
    if (!id || issue.groupKey || issue.key.endsWith('.placements') || first.has(id)) continue;
    first.set(id, { issue, broken: brokenReasons.has(issue.reason) });
  }
  return first;
}
