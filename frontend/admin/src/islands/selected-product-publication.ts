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

/** One line of the mark at a view or placement. */
export type OutlineProblem = { broken: boolean } & (
  | { kind: 'issue'; issue: PlacementPublicationIssue }
  | { kind: 'photos'; state: 'missing' | 'check' | 'add'; count: number }
  | { kind: 'placements'; count: number }
);

/**
 * What the outline marks at each view and placement, by its ID: all its publish problems, the broken ones first. A view
 * without placements already says so there. A closed view also counts its placements with a problem. Alignment is only
 * broken where shoppers see the view: in a new or copied one it was never checked.
 */
export function outlineProblems(
  product: PlacementProduct,
  issues: readonly PlacementPublicationIssue[],
  { isOpen, liveViewIds }: { isOpen(viewId: string): boolean; liveViewIds?: ReadonlySet<string> | undefined },
): ReadonlyMap<string, OutlineProblem[]> {
  const found = new Map<string, OutlineProblem[]>();
  const add = (id: string, problem: OutlineProblem) => found.set(id, [...(found.get(id) ?? []), problem]);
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
    for (const id of ids) add(id, { kind: 'issue', issue, broken });
  }
  for (const view of product.views) {
    // Each photo counts once: one that is gone has no alignment to check.
    const photos = new Map<string, 'missing' | 'check' | 'add'>();
    for (const { viewId, groupKey, reason } of issues) {
      if (viewId !== view.id || !groupKey || photos.get(groupKey) === 'missing') continue;
      photos.set(
        groupKey,
        reason === 'image-unavailable' ? 'missing' : reason === 'variant-alignment-review' ? 'check' : 'add',
      );
    }
    for (const state of ['missing', 'check', 'add'] as const) {
      const count = [...photos.values()].filter((value) => value === state).length;
      if (count) add(view.id, { kind: 'photos', state, count, broken: state === 'missing' });
    }
    if (isOpen(view.id)) continue;
    const placements = view.placements.filter(({ id }) => found.has(id));
    const brokenCount = placements.filter(({ id }) => found.get(id)?.some(({ broken }) => broken)).length;
    if (brokenCount) add(view.id, { kind: 'placements', count: brokenCount, broken: true });
    if (placements.length > brokenCount)
      add(view.id, { kind: 'placements', count: placements.length - brokenCount, broken: false });
  }
  for (const [id, problems] of found)
    found.set(id, [...problems.filter(({ broken }) => broken), ...problems.filter(({ broken }) => !broken)]);
  return found;
}
