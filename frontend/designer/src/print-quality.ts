import type { useLocale } from './customer-locale';
import type { Artwork, Position, Print } from './model';

/** Below this many pixels per inch at its printed size, an image may print blurry. */
export const MIN_PRINT_PPI = 100;
const MM_PER_INCH = 25.4;
/** Stands in for a size the merchant never measured, so that a tiny image is noted there too (394 pixels). */
const UNMEASURED_AREA_MM = { width: 100, height: 100 };

type Size = { width: number; height: number };

/** Pixels per inch of an image that fills the area as far as its shape allows. */
const pixelsPerInch = (pixels: Size, areaMm: Size) =>
  Math.max(pixels.width / areaMm.width, pixels.height / areaMm.height) * MM_PER_INCH;

/**
 * `pixels` is the image file's own size, unknown for a vector file. `areaMm` is the physical box of the chosen size.
 */
export function mayPrintBlurry(pixels: Size | undefined, areaMm: Size): boolean {
  return !!pixels && pixelsPerInch(pixels, areaMm) < MIN_PRINT_PPI;
}

type BlurryPlacement = {
  id: string;
  name: string;
  artworkId: string | null;
  canShrink: boolean;
  /** The pixels an image of this shape needs to print sharp at the chosen size. */
  needed: Size;
};

/**
 * The placements whose image may print blurry at the chosen size, whether its method offers a smaller one, and the
 * pixels needed.
 */
export function blurryPlacements(
  prints: readonly Print[],
  artworks: readonly Artwork[],
  positionFor: (id: string) => Position,
  isOffered: (positionId: string, size: number, method: string) => boolean,
): BlurryPlacement[] {
  return prints.flatMap((print) => {
    const pixels = artworks.find((artwork) => artwork.id === print.artworkId)?.pixels;
    const position = positionFor(print.id);
    const areaMm = position.printAreasMm?.[print.size] ?? UNMEASURED_AREA_MM;
    if (!pixels || !mayPrintBlurry(pixels, areaMm)) return [];
    const canShrink = !!position.printAreasMm?.some(
      (area, size) =>
        pixelsPerInch(pixels, area) > pixelsPerInch(pixels, areaMm) && isOffered(print.id, size, print.method),
    );
    const scale = MIN_PRINT_PPI / pixelsPerInch(pixels, areaMm);
    // The margin keeps a rounding error from asking 1001 pixels where 1000 is enough.
    const atLeast = (edge: number) => Math.ceil(edge * scale - 1e-6);
    const needed = { width: atLeast(pixels.width), height: atLeast(pixels.height) };
    return [{ id: print.id, name: position.name, artworkId: print.artworkId, canShrink, needed }];
  });
}

type Locale = Pick<ReturnType<typeof useLocale>, 't' | 'formatLocale'>;

/** What the buyer can do about it. */
export function printQualityMessage(
  { canShrink, needed }: Pick<BlurryPlacement, 'canShrink' | 'needed'>,
  { t, formatLocale }: Locale,
): string {
  const number = new Intl.NumberFormat(formatLocale);
  const advice = t(canShrink ? 'customer:artwork.printQuality' : 'customer:artwork.printQualityLargerImage');
  return `${advice} ${t('customer:artwork.printQualityPixels', {
    width: number.format(needed.width),
    height: number.format(needed.height),
  })}`;
}

/** One note for all placements with the same advice, naming them. */
export function printQualityNotes(blurry: readonly BlurryPlacement[], locale: Locale): string[] {
  const names = new Map<string, string[]>();
  for (const placement of blurry) {
    const message = printQualityMessage(placement, locale);
    names.set(message, [...(names.get(message) ?? []), placement.name]);
  }
  return [...names].map(([message, positions]) =>
    locale.t('customer:artwork.placementMessage', { positionName: positions.join(', '), message }),
  );
}
