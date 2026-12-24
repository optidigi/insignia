import {
  MerchantDraftSchema,
  type PlacementProduct,
  placementProductSchema,
  variantPhotoSetupSchema,
} from '@insignia/contracts';
import { type GeometryV1, validateGeometry } from '@insignia/visualizer/geometry';
import { placementDraftEqual } from '../placement/placement-draft.mts';
import { getVariantPhotoGroups, pruneVariantPhotoAssignments } from '../placement/placement-variant-photos.mts';
import { addViewsFromImages } from '../placement/placement-workflow-model.mts';
import type { ConfigView } from '../shared/admin-view.ts';
import { legacyVariantPhotos } from './legacy-variant-photos.ts';
import type { PlacementPublicationIssue } from './selected-product-publication.ts';

export class UnsupportedHistoricalPricingError extends Error {}

const featuredOrVariantPhoto = /^(?:product|variant)_[1-9][0-9]{0,19}$/;

/**
 * Shopify lists a featured or variant photo (`product_<id>`, `variant_<id>`) and the same photo as product media
 * (`image_<id>`) at one URL. Show each photo once under its stable media identity and move saved appearance
 * references to it; the catalogue keeps every identity, so earlier drafts and published setups still resolve.
 * An identity the saved geometry already uses wins, so a save keeps recognising its prior image (retained
 * production dimensions depend on that identity).
 */
function eachPhotoOnce(product: PlacementProduct, referenced: ReadonlySet<string>): PlacementProduct {
  const rank = (id: string) => (referenced.has(id) ? 2 : featuredOrVariantPhoto.test(id) ? 0 : 1);
  const owner = new Map<string, string>();
  for (const { id, url } of product.images) {
    const current = owner.get(url);
    if (!id.startsWith('upload_') && (!current || rank(id) > rank(current))) owner.set(url, id);
  }
  const moved = new Map<string, string>();
  const images = product.images.filter(({ id, url }) => {
    const keep = owner.get(url);
    // Distinct media identities are never merged; only a featured/variant alias and the media entry for one photo.
    if (!keep || keep === id || !(featuredOrVariantPhoto.test(id) || featuredOrVariantPhoto.test(keep))) return true;
    moved.set(id, keep);
    return false;
  });
  if (!moved.size) return product;
  const { variantPhotos } = product;
  return {
    ...product,
    images,
    ...(variantPhotos
      ? {
          variantPhotos: {
            ...variantPhotos,
            assignments: variantPhotos.assignments.map((assignment) =>
              assignment.imageId && moved.has(assignment.imageId)
                ? { ...assignment, imageId: moved.get(assignment.imageId) }
                : assignment,
            ),
          },
        }
      : {}),
  };
}

/**
 * A Shopify photo the published setup shows (a view's image or an appearance photo) is no longer one of the
 * product's images in Shopify (spec §15: removing media keeps published references, so shoppers still see it until
 * a new publish). Insignia uploads are never Shopify photos. Without a complete fresh image list nothing is claimed:
 * a product with more photos than one read returns could otherwise look as if a photo was removed.
 */
export function productPhotoRemovedInShopify(view: ConfigView): boolean {
  const setup = view.config?.publishedSetup?.product;
  return !!setup && removedPhotoIssues(view, setup).length > 0;
}

/** Whether publishing this draft would change nothing. A method that no placement uses any more stays in the setup, and
 * a new price of it goes to the draft only, because nothing that customers can buy changes. */
export function sameAsPublished(draft: PlacementProduct, published: PlacementProduct): boolean {
  const offered = ({ methods, ...product }: PlacementProduct) => {
    const used = new Set(product.views.flatMap((view) => view.placements.flatMap((placement) => placement.methodIds)));
    return { ...product, methods: methods.filter((method) => used.has(method.id)) };
  };
  return placementDraftEqual(offered(draft), offered(published));
}

/** The draft a new or removed setup has, which the Products list leaves out by the same test. */
export function isBlankSetup(draft: unknown): boolean {
  const { success, data } = MerchantDraftSchema.safeParse(draft);
  return success && !data.selectedSetup && !data.methods.length && !data.placements.length;
}

/**
 * #1369: nothing was set up yet, so the editor starts with the first Shopify photo as its first view. It is not stored:
 * the first real change saves it. `product_…` can be a still from a video, so only an `image_…` counts.
 */
export function withFirstPhoto(
  { config }: Pick<ConfigView, 'config'>,
  product: PlacementProduct,
  viewId: string,
  baseName: string,
): PlacementProduct {
  const photo = product.images.find((image) => image.id.startsWith('image_'));
  return photo && !product.views.length && (!config || isBlankSetup(config.draft))
    ? addViewsFromImages(product, [{ imageId: photo.id, id: viewId }], baseName)
    : product;
}

/** The photos `product` still lists that are gone from the product in Shopify; none without a complete image list. */
export function removedPhotoIds(
  { product: { images, imagesTruncated } }: Pick<ConfigView, 'product'>,
  product: Pick<PlacementProduct, 'images'>,
): ReadonlySet<string> {
  if (!images || imagesTruncated !== false) return new Set();
  const inShopify = new Set(images.map((image) => image.id));
  return new Set(
    product.images.map((image) => image.id).filter((id) => !id.startsWith('upload_') && !inShopify.has(id)),
  );
}

/** Each view and appearance of `product` that shows such a photo, as the step where another one is chosen. */
export function removedPhotoIssues(
  config: Pick<ConfigView, 'product'>,
  product: PlacementProduct,
): PlacementPublicationIssue[] {
  const byUrl = new Map(product.images.map((image) => [image.url, image.id]));
  const gone = removedPhotoIds(config, product);
  const removed = (id: string | undefined) => !!id && gone.has(id);
  // A photo kept for an earlier grouping is not shown to anyone.
  const groups = new Set(getVariantPhotoGroups(product).map((group) => group.key));
  return [
    ...product.views
      .filter((view) => removed(byUrl.get(view.imageUrl)))
      .map((view) => ({ key: `views.${view.id}.imageUrl`, reason: 'image-unavailable' as const, viewId: view.id })),
    ...(product.variantPhotos?.assignments ?? [])
      .filter((assignment) => groups.has(assignment.groupKey) && removed(assignment.imageId))
      .map(({ viewId, groupKey }) => ({
        // The same appearance can also need its alignment checked; the publish dialog lists both by key.
        key: `variantPhotos.${viewId}.${groupKey}.removed`,
        reason: 'image-unavailable' as const,
        viewId,
        groupKey,
      })),
  ];
}

/**
 * `product` without its uploaded photos that are no longer stored (`stored` are the ones that are), and the keys of
 * the publish problems of every view and appearance that showed one. Those need another photo.
 */
export function withoutGoneUploads(
  product: PlacementProduct,
  stored: readonly Pick<PlacementProduct['images'][number], 'id'>[],
): { product: PlacementProduct; gone: ReadonlySet<string> } {
  const kept = new Set(stored.map((image) => image.id));
  const images = product.images.filter((image) => image.id.startsWith('upload_') && !kept.has(image.id));
  if (!images.length) return { product, gone: new Set() };
  const goneIds = new Set(images.map((image) => image.id));
  const goneUrls = new Set(images.map((image) => image.url));
  return {
    product: pruneVariantPhotoAssignments({
      ...product,
      images: product.images.filter((image) => !goneIds.has(image.id)),
      views: product.views.map((view) => (goneUrls.has(view.imageUrl) ? { ...view, imageUrl: '' } : view)),
    }),
    gone: new Set([
      ...product.views.filter((view) => goneUrls.has(view.imageUrl)).map(({ id }) => `views.${id}.imageUrl`),
      ...(product.variantPhotos?.assignments ?? [])
        .filter(({ imageId }) => !!imageId && goneIds.has(imageId))
        .map(({ viewId, groupKey }) => `variantPhotos.${viewId}.${groupKey}`),
    ]),
  };
}

/** Project real persisted authoring state. Legacy copied values remain product-owned, never inferred inherited. */
export function selectedProductFromConfig(view: ConfigView): PlacementProduct {
  return eachPhotoOnce(projectConfig(view), geometryPhotos(view));
}

function geometryPhotos(view: ConfigView): ReadonlySet<string> {
  if (!view.config) return new Set();
  try {
    const geometry = validateGeometry(MerchantDraftSchema.parse(view.config.draft).geometry as GeometryV1);
    return new Set(
      geometry.views.flatMap((item) => [
        ...(item.image ? [item.image.revisionId] : []),
        ...item.variantImages.map((variant) => variant.image.revisionId),
      ]),
    );
  } catch {
    return new Set();
  }
}

function projectConfig(view: ConfigView): PlacementProduct {
  const catalog = view.product;
  const images = catalog.images ?? [];
  if (!view.config)
    return placementProductSchema.parse({
      id: catalog.id,
      title: catalog.title,
      images,
      methods: [],
      views: [],
      ...variantPhotos(catalog),
    });
  const draft = MerchantDraftSchema.parse(view.config.draft);
  const retainedChoices = draft.productionOptions.length
    ? {
        productionChoices: {
          definitions: structuredClone(draft.productionOptions),
          labels: {
            ...(draft.labels?.options ? { options: structuredClone(draft.labels.options) } : {}),
            ...(draft.labels?.values ? { values: structuredClone(draft.labels.values) } : {}),
          },
        },
      }
    : {};
  if (draft.selectedSetup) {
    const saved = draft.selectedSetup.product;
    const { variantPhotos: _priorVariantPhotos, ...independentSaved } = saved;
    if (saved.variantPhotos && (catalog.variantsTruncated || !catalog.options))
      throw new Error('Complete current variant metadata required');
    const actual = variantPhotos(catalog).variantPhotos;
    const groupingOptionIds =
      saved.variantPhotos?.groupingOptionIds.filter((id) => actual?.options.some((option) => option.id === id)) ?? [];
    const remapped = actual && saved.variantPhotos ? renamedValueAssignments(saved.variantPhotos, actual.variants) : [];
    const retained =
      actual && saved.variantPhotos
        ? remapped.filter(
            (assignment) =>
              variantPhotoSetupSchema.safeParse({ ...actual, groupingOptionIds, assignments: [assignment] }).success,
          )
        : [];
    const appearancesRemoved =
      !!saved.variantPhotos &&
      (retained.length !== saved.variantPhotos.assignments.length ||
        groupingOptionIds.length !== saved.variantPhotos.groupingOptionIds.length);
    const media = new Map(saved.images.map((image) => [image.id, image]));
    for (const image of images) media.set(image.id, image);
    const oldByUrl = new Map(saved.images.map((image) => [image.url, image.id]));
    return placementProductSchema.parse({
      ...independentSaved,
      ...retainedChoices,
      ...(actual ? { variantPhotos: { ...actual, groupingOptionIds, assignments: retained } } : {}),
      id: catalog.id,
      title: catalog.title,
      images: [...media.values()],
      views: saved.views.map((item) => {
        const fresh = media.get(oldByUrl.get(item.imageUrl) ?? '');
        const measuredOn = media.get(oldByUrl.get(item.calibration?.imageUrl ?? '') ?? '');
        const reviewed = appearancesRemoved && item.placements.length ? { ...item, needsAlignmentReview: true } : item;
        return fresh
          ? {
              ...reviewed,
              imageUrl: fresh.url,
              imageWidth: fresh.width,
              imageHeight: fresh.height,
              // An upload gets a new address each time; a measurement follows the upload it was made on.
              ...(item.calibration && measuredOn?.id.startsWith('upload_')
                ? { calibration: { ...item.calibration, imageUrl: measuredOn.url } }
                : {}),
              ...(item.placements.length && !fresh.id.startsWith('upload_') && item.imageUrl !== fresh.url
                ? { needsAlignmentReview: true }
                : {}),
            }
          : reviewed;
      }),
    });
  }
  const geometry = validateGeometry(draft.geometry as GeometryV1);
  const untouchedScaffold =
    !draft.methods.length &&
    !draft.placements.length &&
    !draft.productionOptions.length &&
    !draft.pricingRules.length &&
    !draft.labels &&
    geometry.views.length === 1 &&
    geometry.views[0]?.id === 'front' &&
    !geometry.views[0].image &&
    !geometry.views[0].variantImages.length &&
    !geometry.views[0].placements.length &&
    !geometry.steps.length;
  if (untouchedScaffold)
    return placementProductSchema.parse({
      id: catalog.id,
      title: catalog.title,
      images,
      methods: [],
      views: [],
      ...variantPhotos(catalog),
    });
  const priceScopes = new Set<string>();
  if (
    draft.pricingRules.some((rule) => {
      if (
        rule.role !== 'unit' ||
        rule.scope.kind !== 'step' ||
        !rule.scope.methodId ||
        rule.methodUnitMultiplicity !== undefined ||
        rule.rate.kind !== 'fixed' ||
        rule.rate.amount.presentmentOverrides.length ||
        rule.rate.amount.shopDecimal.startsWith('-')
      )
        return true;
      const key = JSON.stringify([rule.scope.placementId, rule.scope.stepId, rule.scope.methodId]);
      if (priceScopes.has(key)) return true;
      priceScopes.add(key);
      return false;
    })
  )
    throw new UnsupportedHistoricalPricingError(
      'Review unsupported historical pricing before adopting the selected editor',
    );
  const methods = draft.methods.map((method) => ({
    id: method.id,
    name: draft.labels?.methods?.[method.id] ?? method.id,
    pricing: 'product' as const,
    amount: '',
  }));
  const views = geometry.views.map((item) => {
    const image = item.image ? images.find((candidate) => candidate.id === item.image?.revisionId) : undefined;
    return {
      id: item.id,
      name: draft.labels?.views?.[item.id] ?? item.id,
      imageUrl: image?.url ?? '',
      imageWidth: item.image?.width ?? 1,
      imageHeight: item.image?.height ?? 1,
      ...(item.image && !image ? { needsAlignmentReview: true } : {}),
      placements: item.placements.map((area) => {
        const placement = draft.placements.find((candidate) => candidate.id === area.id);
        if (!placement) throw new Error('Published placement references changed');
        const sizes = placement.allowedStepIds.map((id) => {
          const step = geometry.steps.find((candidate) => candidate.id === id);
          if (!step) throw new Error('Decoration size references changed');
          const prices: Record<string, string> = {};
          for (const methodId of placement.allowedMethodIds) {
            const rule = draft.pricingRules.find(
              (candidate) =>
                candidate.scope.kind === 'step' &&
                candidate.scope.placementId === placement.id &&
                candidate.scope.stepId === id &&
                candidate.scope.methodId === methodId,
            );
            if (rule?.rate.kind === 'fixed') prices[methodId] = rule.rate.amount.shopDecimal;
          }
          return {
            id,
            name: draft.labels?.steps?.[id] ?? id,
            widthPercent: String(step.widthFraction * 100),
            ...(step.heightFraction !== step.widthFraction || step.widthFraction < 0.01
              ? { heightPercent: String(step.heightFraction * 100) }
              : {}),
            prices,
          };
        });
        return {
          id: area.id,
          name: draft.labels?.placements?.[area.id] ?? area.id,
          rect: area.rect,
          widthCm: '',
          heightCm: '',
          methodIds: placement.allowedMethodIds,
          sizes,
          logoLaterAllowed: placement.logoLaterAllowed,
          customPlacementAllowed: false,
        };
      }),
    };
  });
  return placementProductSchema.parse({
    ...retainedChoices,
    id: catalog.id,
    title: catalog.title,
    images,
    methods,
    views,
    ...(geometry.views.some(
      (view) => view.variantImages.length || view.placements.some((area) => area.variantOverrides?.length),
    )
      ? { variantPhotos: legacyVariantPhotos({ geometry, catalog, views, images }) }
      : variantPhotos(catalog)),
  });
}

type SavedVariantPhotos = NonNullable<PlacementProduct['variantPhotos']>;

/**
 * Shopify keeps variant IDs when a merchant renames an option value (Zwart → Black), but the saved
 * assignment keys carry the old value text (#573). Re-key each assignment through its saved variants:
 * when all of them still exist and now share one current value per keyed option, the photo follows the
 * rename (and a swap of two names). Anything ambiguous keeps the old key and is dropped as before.
 */
function renamedValueAssignments(
  saved: SavedVariantPhotos,
  currentVariants: readonly { id: string; optionValues: Record<string, string> }[],
): SavedVariantPhotos['assignments'] {
  const current = new Map(currentVariants.map((variant) => [variant.id, variant.optionValues]));
  const next = saved.assignments.map((assignment) => {
    let key: [string, string][];
    try {
      key = JSON.parse(assignment.groupKey) as [string, string][];
    } catch {
      return assignment;
    }
    if (!Array.isArray(key) || !key.length) return assignment;
    const members = saved.variants.filter((variant) =>
      key.every(([optionId, valueId]) => variant.optionValues[optionId] === valueId),
    );
    if (!members.length) return assignment;
    const keys = new Set<string>();
    for (const member of members) {
      const values = current.get(member.id);
      if (!values || key.some(([optionId]) => !values[optionId])) return assignment;
      keys.add(JSON.stringify(key.map(([optionId]) => [optionId, values[optionId]])));
    }
    return keys.size === 1 ? { ...assignment, groupKey: [...keys][0]! } : assignment;
  });
  // Two old groups collapsing onto one current value cannot both keep their photo; keep neither rename.
  const seen = new Map<string, number>();
  for (const assignment of next) {
    const slot = JSON.stringify([assignment.groupKey, assignment.viewId]);
    seen.set(slot, (seen.get(slot) ?? 0) + 1);
  }
  return next.map((assignment, index) =>
    (seen.get(JSON.stringify([assignment.groupKey, assignment.viewId])) ?? 0) > 1
      ? saved.assignments[index]!
      : assignment,
  );
}

function variantPhotos(catalog: ConfigView['product']) {
  if (!catalog.options?.length || catalog.variantsTruncated) return {};
  const options = catalog.options.map((option) => ({
    id: option.id,
    name: option.name,
    values: option.values.map((label) => ({ id: label, label })),
  }));
  const variants = catalog.variants.map((variant) => ({
    id: variant.id,
    label: variant.title,
    optionValues: Object.fromEntries(
      options.map((option) => [
        option.id,
        variant.selectedOptions.find((choice) => choice.name === option.name)?.value ?? '',
      ]),
    ),
  }));
  return { variantPhotos: { options, variants, groupingOptionIds: [], assignments: [] } };
}
