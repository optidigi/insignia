import { POSITION_TOLERANCE, RECT_TOLERANCE } from '@insignia/contracts/geometry-tolerance';

/** Percentages of the fitted garment image content rectangle. */
export interface PercentPoint {
  x: number;
  y: number;
}

/** x/y are the center, in image percentages. */
export interface MovementArea extends PercentPoint {
  width: number;
  height: number;
}

/** x/y are the top-left, in image percentages. */
export interface ArtworkFootprint extends PercentPoint {
  width: number;
  height: number;
}

export interface PositionGeometry {
  x: number;
  y: number;
  width: number;
  dimensions: readonly number[];
  maximumHeight?: number | undefined;
  sizeLabels?: readonly string[] | undefined;
  sizeBounds?: readonly { width: number; maximumHeight: number }[] | undefined;
  movementArea?: MovementArea | undefined;
}

export interface PrintGeometry {
  size: number;
  position?: PercentPoint | undefined;
}

const EDGE_EPSILON = RECT_TOLERANCE * 100;
const POSITION_EPSILON = POSITION_TOLERANCE * 100;

export function samePoint(left: PercentPoint, right: PercentPoint): boolean {
  return Math.abs(left.x - right.x) <= 0.000001 && Math.abs(left.y - right.y) <= 0.000001;
}

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** An area that touches the image's edge can land a rounding error outside it. */
export function areaInImage(area: MovementArea): boolean {
  return (
    Number.isFinite(area.x) &&
    Number.isFinite(area.y) &&
    finitePositive(area.width) &&
    finitePositive(area.height) &&
    area.x - area.width / 2 >= -EDGE_EPSILON &&
    area.x + area.width / 2 <= 100 + EDGE_EPSILON &&
    area.y - area.height / 2 >= -EDGE_EPSILON &&
    area.y + area.height / 2 <= 100 + EDGE_EPSILON
  );
}

export function resolvePrintCenter(
  position: Pick<PositionGeometry, 'x' | 'y'>,
  print: Pick<PrintGeometry, 'position'>,
): PercentPoint {
  return print.position ?? { x: position.x, y: position.y };
}

export function printWidthPercent(
  position: Pick<PositionGeometry, 'width' | 'dimensions' | 'sizeBounds'>,
  sizeIndex: number,
): number {
  if (position.sizeBounds) {
    const bounds = position.sizeBounds[sizeIndex];
    if (!Number.isInteger(sizeIndex) || !bounds || !finitePositive(bounds.width))
      throw new Error('invalid print size geometry');
    return bounds.width;
  }
  const selectedWidth = position.dimensions[sizeIndex];
  const referenceWidth = position.dimensions[0];
  if (
    !Number.isInteger(sizeIndex) ||
    !finitePositive(position.width) ||
    selectedWidth === undefined ||
    referenceWidth === undefined ||
    !finitePositive(selectedWidth) ||
    !finitePositive(referenceWidth)
  )
    throw new Error('invalid print size geometry');
  const width = (position.width * selectedWidth) / referenceWidth;
  if (!finitePositive(width)) throw new Error('invalid print width geometry');
  return width;
}

export function printWidthPercentForArtwork(
  position: Pick<PositionGeometry, 'width' | 'dimensions' | 'maximumHeight' | 'sizeBounds'>,
  sizeIndex: number,
  artworkAspectRatio: number,
  imageAspectRatio: number,
): number {
  const width = printWidthPercent(position, sizeIndex);
  if (position.sizeBounds) {
    const height = position.sizeBounds[sizeIndex]?.maximumHeight;
    if (!height || !finitePositive(artworkAspectRatio) || !finitePositive(imageAspectRatio)) return 0;
    return Math.min(width, (height * artworkAspectRatio) / imageAspectRatio);
  }
  if (position.maximumHeight === undefined) return width;
  const referenceWidth = position.dimensions[0];
  const selectedWidth = position.dimensions[sizeIndex];
  if (
    !finitePositive(position.maximumHeight) ||
    referenceWidth === undefined ||
    selectedWidth === undefined ||
    !finitePositive(artworkAspectRatio) ||
    !finitePositive(imageAspectRatio)
  )
    return 0;
  const heightEnvelope = (position.maximumHeight * selectedWidth) / referenceWidth;
  return Math.min(width, (heightEnvelope * artworkAspectRatio) / imageAspectRatio);
}

/** A position's area in a square thumbnail that shows the whole photo, in percent of the thumbnail. */
export function positionMarker(
  position: Pick<PositionGeometry, 'x' | 'y' | 'width' | 'maximumHeight'>,
  imageAspectRatio: number,
): MovementArea {
  const contentWidth = Math.min(1, imageAspectRatio);
  const contentHeight = Math.min(1, 1 / imageAspectRatio);
  const width = position.width * contentWidth;
  const height = position.maximumHeight === undefined ? width : position.maximumHeight * contentHeight;
  // A small area grows as a whole, so it stays visible and keeps its shape.
  const scale = Math.min(Math.max(1, 15 / Math.min(width, height)), Math.max(1, 100 / Math.max(width, height)));
  return {
    x: 50 + (position.x - 50) * contentWidth,
    y: 50 + (position.y - 50) * contentHeight,
    width: width * scale,
    height: height * scale,
  };
}

export function printSizeLabel(
  position: Pick<PositionGeometry, 'dimensions' | 'sizeLabels'>,
  sizeIndex: number,
  centimeterLabel: (dimension: number) => string = (dimension) => `${dimension} cm`,
): string {
  const dimension = position.dimensions[sizeIndex];
  if (!Number.isInteger(sizeIndex) || dimension === undefined) throw new Error('invalid print size label');
  return position.sizeLabels?.[sizeIndex] ?? centimeterLabel(dimension);
}

/** The box includes transparent padding, because aspect comes from the whole raster. */
export function artworkFootprint(
  center: PercentPoint,
  widthPercent: number,
  artworkAspectRatio: number,
  imageAspectRatio: number,
): ArtworkFootprint | null {
  if (
    !Number.isFinite(center.x) ||
    center.x < 0 ||
    center.x > 100 ||
    !Number.isFinite(center.y) ||
    center.y < 0 ||
    center.y > 100 ||
    !finitePositive(widthPercent) ||
    widthPercent > 100 ||
    !finitePositive(artworkAspectRatio) ||
    !finitePositive(imageAspectRatio)
  )
    return null;

  const height = (widthPercent * imageAspectRatio) / artworkAspectRatio;
  if (!finitePositive(height) || height > 100 + EDGE_EPSILON) return null;
  return {
    x: center.x - widthPercent / 2,
    y: center.y - height / 2,
    width: widthPercent,
    height,
  };
}

export interface PhotoPlacement {
  position: PositionGeometry;
  imageAspectRatio: number;
}

export function allowedCenters(
  photos: readonly PhotoPlacement[],
  sizeIndex: number,
  artworkAspectRatio: number,
): { minX: number; maxX: number; minY: number; maxY: number } | null {
  if (!photos.length) return null;
  const range = { minX: 0, maxX: 100, minY: 0, maxY: 100 };
  for (const { position, imageAspectRatio } of photos) {
    const area = position.movementArea;
    if (!area || !areaInImage(area)) return null;
    const footprint = artworkFootprint(
      { x: 50, y: 50 },
      printWidthPercentForArtwork(position, sizeIndex, artworkAspectRatio, imageAspectRatio),
      artworkAspectRatio,
      imageAspectRatio,
    );
    if (!footprint) return null;
    const roomX = (area.width - footprint.width) / 2;
    const roomY = (area.height - footprint.height) / 2;
    range.minX = Math.max(range.minX, area.x - roomX);
    range.maxX = Math.min(range.maxX, area.x + roomX);
    range.minY = Math.max(range.minY, area.y - roomY);
    range.maxY = Math.min(range.maxY, area.y + roomY);
  }
  return range.minX <= range.maxX + EDGE_EPSILON && range.minY <= range.maxY + EDGE_EPSILON ? range : null;
}

export function clampArtworkCenter(
  requested: PercentPoint,
  photos: readonly PhotoPlacement[],
  sizeIndex: number,
  artworkAspectRatio: number,
): PercentPoint | null {
  const range = allowedCenters(photos, sizeIndex, artworkAspectRatio);
  if (!range || !Number.isFinite(requested.x) || !Number.isFinite(requested.y)) return null;
  return {
    x: Math.min(range.maxX, Math.max(range.minX, requested.x)),
    y: Math.min(range.maxY, Math.max(range.minY, requested.y)),
  };
}

/** A saved position is rounded to a millionth of the image, so it may be that much outside. */
export function isPrintAllowed(
  print: PrintGeometry,
  photos: readonly PhotoPlacement[],
  artworkAspectRatio: number,
): boolean {
  return (
    photos.length > 0 &&
    photos.every((photo) => {
      const center = resolvePrintCenter(photo.position, print);
      const clamped = clampArtworkCenter(center, [photo], print.size, artworkAspectRatio);
      return (
        clamped !== null &&
        Math.abs(clamped.x - center.x) <= POSITION_EPSILON &&
        Math.abs(clamped.y - center.y) <= POSITION_EPSILON
      );
    })
  );
}

/** The merchant's own center on every photo counts as no position. */
export function printAtCenter<P extends PrintGeometry>(
  print: P,
  photos: readonly PhotoPlacement[],
  center: PercentPoint,
): P {
  const isDefault = photos.every(({ position }) => samePoint(position, center));
  return { ...print, position: isDefault ? undefined : center };
}

export function printAtSize<P extends PrintGeometry>(
  print: P,
  sizeIndex: number,
  photos: readonly PhotoPlacement[],
  artworkAspectRatio: number,
): P {
  const resized = { ...print, size: sizeIndex };
  const [shown] = photos;
  if (!shown || isPrintAllowed(resized, photos, artworkAspectRatio)) return resized;
  const center = clampArtworkCenter(resolvePrintCenter(shown.position, print), photos, sizeIndex, artworkAspectRatio);
  return center ? printAtCenter(resized, photos, center) : { ...resized, position: undefined };
}

export function availablePrintSizes(
  print: PrintGeometry,
  photos: readonly PhotoPlacement[],
  artworkAspectRatio: number,
): number[] {
  return (photos[0]?.position.dimensions ?? []).flatMap((_, sizeIndex) =>
    isPrintAllowed(printAtSize(print, sizeIndex, photos, artworkAspectRatio), photos, artworkAspectRatio)
      ? [sizeIndex]
      : [],
  );
}
