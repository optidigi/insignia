import type { useLocale } from './customer-locale';
import type { Artwork, Position, Print } from './model';

/** Below this many pixels per inch at its printed size, an image may print blurry. */
export const MIN_PRINT_PPI = 100;
const MM_PER_INCH = 25.4;

type Size = { width: number; height: number };

/** Pixels per inch of an image that fills the area as far as its shape allows. */
const pixelsPerInch = (pixels: Size, areaMm: Size) =>
  Math.max(pixels.width / areaMm.width, pixels.height / areaMm.height) * MM_PER_INCH;

/**
 * `pixels` is the image file's own size, unknown for a vector file. `areaMm` is the physical box of the chosen size,
 * unknown where the merchant gave none.
 */
export function mayPrintBlurry(pixels: Size | undefined, areaMm: Size | undefined): boolean {
  return !!pixels && !!areaMm && pixelsPerInch(pixels, areaMm) < MIN_PRINT_PPI;
}

type BlurryPlacement = { id: string; name: string; artworkId: string | null; canShrink: boolean };

/** The placements whose image may print blurry at the chosen size, and whether its method offers a smaller one. */
export function blurryPlacements(
  prints: readonly Print[],
  artworks: readonly Artwork[],
  positionFor: (id: string) => Position,
  isOffered: (positionId: string, size: number, method: string) => boolean,
): BlurryPlacement[] {
  return prints.flatMap((print) => {
    const pixels = artworks.find((artwork) => artwork.id === print.artworkId)?.pixels;
    const position = positionFor(print.id);
    const areaMm = position.printAreasMm?.[print.size];
    if (!pixels || !areaMm || !mayPrintBlurry(pixels, areaMm)) return [];
    const canShrink = !!position.printAreasMm?.some(
      (area, size) =>
        pixelsPerInch(pixels, area) > pixelsPerInch(pixels, areaMm) && isOffered(print.id, size, print.method),
    );
    return [{ id: print.id, name: position.name, artworkId: print.artworkId, canShrink }];
  });
}

/** What the buyer can do about it. */
export const printQualityMessage = ({ canShrink }: Pick<BlurryPlacement, 'canShrink'>) =>
  canShrink ? 'customer:artwork.printQuality' : 'customer:artwork.printQualityLargerImage';

/** One note for all placements with the same advice, naming them. */
export function printQualityNotes(blurry: readonly BlurryPlacement[], t: ReturnType<typeof useLocale>['t']): string[] {
  return [true, false].flatMap((canShrink) => {
    const placements = blurry.filter((placement) => placement.canShrink === canShrink);
    return placements.length
      ? [
          t('customer:artwork.placementMessage', {
            positionName: placements.map((placement) => placement.name).join(', '),
            message: t(printQualityMessage({ canShrink })),
          }),
        ]
      : [];
  });
}
