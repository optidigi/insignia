import type { Artwork, Position, Print } from './model';

/** Below this many pixels per inch at its printed size, an image may print blurry. */
export const MIN_PRINT_PPI = 100;
const MM_PER_INCH = 25.4;

type Size = { width: number; height: number };

/**
 * `pixels` is the image file's own size, unknown for a vector file. `areaMm` is the physical box of the chosen size,
 * unknown where the merchant gave none. The image fills the box as far as its shape allows.
 */
export function mayPrintBlurry(pixels: Size | undefined, areaMm: Size | undefined): boolean {
  if (!pixels || !areaMm) return false;
  const ppi = Math.max(pixels.width / areaMm.width, pixels.height / areaMm.height) * MM_PER_INCH;
  return ppi < MIN_PRINT_PPI;
}

/** The placements whose image may print blurry at the chosen size. */
export function blurryPlacements(
  prints: readonly Print[],
  artworks: readonly Artwork[],
  positionFor: (id: string) => Position,
): { id: string; name: string; artworkId: string | null }[] {
  return prints.flatMap((print) => {
    const pixels = artworks.find((artwork) => artwork.id === print.artworkId)?.pixels;
    const position = positionFor(print.id);
    return mayPrintBlurry(pixels, position.printAreasMm?.[print.size])
      ? [{ id: print.id, name: position.name, artworkId: print.artworkId }]
      : [];
  });
}
