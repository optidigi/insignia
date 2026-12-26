import {
  getVariantPhotoGroups,
  resolveVariantPhotoView,
  setVariantPhotoGrouping,
  setVariantPhotoImage,
} from './placement-variant-photos.mts';
import type { PlacementProduct } from './placement-workflow-model.mts';

export type LinkedPhotos = ReadonlyMap<string, string>;

export function linkedPhotosOf(
  variants: readonly { id: string; imageUrl: string | null }[],
  images: PlacementProduct['images'],
): LinkedPhotos {
  const byUrl = new Map(images.map((image) => [image.url, image.id]));
  return new Map(
    variants.flatMap(({ id, imageUrl }) => {
      const imageId = imageUrl ? byUrl.get(imageUrl) : undefined;
      return imageId ? [[id, imageId] as const] : [];
    }),
  );
}

export function linkedGroupPhotos(product: PlacementProduct, linked: LinkedPhotos) {
  const photos = new Map<string, string>();
  let conflict = false;
  for (const group of getVariantPhotoGroups(product)) {
    const [imageId, other] = new Set(group.variantIds.flatMap((id) => linked.get(id) ?? []));
    if (other) conflict = true;
    else if (imageId) photos.set(group.key, imageId);
  }
  return { photos, conflict };
}

function choices(ids: readonly string[], size: number): string[][] {
  if (!size) return [[]];
  return ids.flatMap((id, index) => choices(ids.slice(index + 1), size - 1).map((rest) => [id, ...rest]));
}

export function linkedPhotoGrouping(product: PlacementProduct, linked: LinkedPhotos): string[] | null {
  const setup = product.variantPhotos;
  if (!setup || new Set(linked.values()).size < 2) return null;
  const optionIds = setup.options.map(({ id }) => id);
  for (let size = 1; size <= optionIds.length; size++) {
    const fitting = choices(optionIds, size).flatMap((groupingOptionIds) => {
      const grouped = { ...product, variantPhotos: { ...setup, groupingOptionIds, assignments: [] } };
      const { photos, conflict } = linkedGroupPhotos(grouped, linked);
      // All options together always fit, also around one wrong link: then two groups share a photo.
      if (conflict || (size > 1 && new Set(photos.values()).size < photos.size)) return [];
      const shown = new Map(
        getVariantPhotoGroups(grouped).flatMap(({ key, variantIds }) => variantIds.map((id) => [id, photos.get(key)])),
      );
      return [{ groupingOptionIds, shown: JSON.stringify(setup.variants.map(({ id }) => shown.get(id) ?? '')) }];
    });
    const [first, ...others] = fitting;
    if (!first) continue;
    if (others.some(({ shown }) => shown !== first.shown)) return null;
    if (setup.variants.every(({ id }) => linked.has(id))) return first.groupingOptionIds;
    // Keep an unlinked variant on the main photo. Split only when a group mixes
    // linked and unlinked variants, even if several groups then share a photo.
    for (let count = size; count <= optionIds.length; count++) {
      for (const groupingOptionIds of choices(optionIds, count)) {
        const grouped = { ...product, variantPhotos: { ...setup, groupingOptionIds, assignments: [] } };
        if (
          getVariantPhotoGroups(grouped).every(
            ({ variantIds }) => new Set(variantIds.map((id) => linked.get(id))).size === 1,
          )
        )
          return groupingOptionIds;
      }
    }
    return null;
  }
  return null;
}

const viewPhoto = (product: PlacementProduct, viewId: string) => {
  const url = product.views.find((view) => view.id === viewId)?.imageUrl;
  return product.images.find((image) => image.url === url)?.id;
};

export function withLinkedPhotos(product: PlacementProduct, viewId: string, linked: LinkedPhotos): PlacementProduct {
  const setup = product.variantPhotos;
  const main = viewPhoto(product, viewId);
  if (!setup || setup.assignments.length) return product;
  if (!main || ![...linked.values()].includes(main)) return product;
  if (setup.groupingOptionIds.length) return fillLinkedPhotos(product, product, linked);
  const grouping = linkedPhotoGrouping(product, linked);
  return grouping ? regroupWithLinkedPhotos(product, grouping, linked) : product;
}

export function regroupWithLinkedPhotos(
  product: PlacementProduct,
  optionIds: readonly string[],
  linked: LinkedPhotos,
): PlacementProduct {
  const regrouped = setVariantPhotoGrouping(product, optionIds);
  return regrouped === product ? product : fillLinkedPhotos(product, regrouped, linked);
}

/** A group gets its linked photo only when the merchant chose nothing for it or its sources. */
function fillLinkedPhotos(product: PlacementProduct, regrouped: PlacementProduct, linked: LinkedPhotos) {
  const linkedIds = new Set(linked.values());
  const view =
    product.views.find(({ id }) => linkedIds.has(viewPhoto(product, id) ?? '')) ??
    (product.views.length === 1 ? product.views[0] : undefined);
  if (!view) return regrouped;
  const chosen = (current: PlacementProduct, key: string) =>
    current.variantPhotos?.assignments.find((item) => item.viewId === view.id && item.groupKey === key);
  const { photos } = linkedGroupPhotos(regrouped, linked);
  const earlier = getVariantPhotoGroups(product);
  return getVariantPhotoGroups(regrouped).reduce((current, group) => {
    const imageId = photos.get(group.key);
    if (!imageId || chosen(regrouped, group.key) || group.variantIds.some((id) => !linked.has(id))) return current;
    const otherChoice = earlier.some((source) => {
      const choice = source.variantIds.some((id) => group.variantIds.includes(id)) && chosen(product, source.key);
      return choice && choice.imageId !== imageId;
    });
    return otherChoice ? current : setVariantPhotoImage(current, view.id, [group.key], imageId);
  }, regrouped);
}

const sameShape = 0.02;

/** Another shape: the shared artwork area can sit elsewhere on the product. */
export function variantPhotoCards(product: PlacementProduct, viewId: string) {
  const { view: main } = resolveVariantPhotoView(product, viewId);
  const groups = getVariantPhotoGroups(product);
  return groups.map((group) => {
    const resolved = resolveVariantPhotoView(product, viewId, group.key, groups);
    const { imageWidth, imageHeight } = resolved.view;
    return {
      group,
      resolved,
      imageUrl: resolved.status === 'ready' ? resolved.view.imageUrl : '',
      otherShape:
        resolved.imageSource === 'assigned' &&
        Math.abs(imageWidth / imageHeight / (main.imageWidth / main.imageHeight) - 1) > sameShape,
    };
  });
}

export function mainPhotoGroupKey(product: PlacementProduct, viewId: string): string | undefined {
  const main = resolveVariantPhotoView(product, viewId).view.imageUrl;
  return variantPhotoCards(product, viewId).find(({ imageUrl }) => imageUrl && imageUrl === main)?.group.key;
}
