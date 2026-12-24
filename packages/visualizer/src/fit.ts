/** Artwork fills its area as far as its shape allows: in every preview, on the production sheet and in the Designer. */
export function fitSize(area: { width: number; height: number }, aspectRatio: number) {
  const width = Math.min(area.width, area.height * aspectRatio);
  return { width, height: width / aspectRatio };
}

/** Below this many pixels per inch at its printed size, an image is too small. */
const LOW_PPI = 72;
/** The pixels per inch we advise. Higher than the limit: an image that only just passes still looks soft. */
const SHARP_PPI = 100;
const MM_PER_INCH = 25.4;

/**
 * The pixels an image of this shape needs for a sharp print, when it is clearly too small for its area. Otherwise
 * undefined, also when the area was never measured or the pixels aren't known, as for a vector file.
 */
export function lowResolution(
  pixels: { width: number; height: number } | undefined,
  areaMm: { width: number; height: number } | undefined,
): { width: number; height: number } | undefined {
  if (!pixels || !areaMm) return undefined;
  const perInch = (pixels.width / fitSize(areaMm, pixels.width / pixels.height).width) * MM_PER_INCH;
  // The margins keep a rounding error from noting an image with exactly enough pixels, or asking one pixel too many.
  if (perInch >= LOW_PPI - 1e-4) return undefined;
  const atLeast = (edge: number) => Math.ceil((edge * SHARP_PPI) / perInch - 1e-6);
  return { width: atLeast(pixels.width), height: atLeast(pixels.height) };
}

/**
 * A printed size in centimetres, "4.8 × 4.1", from millimetres. Merchants read the production sheet's whole millimetres;
 * shoppers read steps of five. Empty when a side rounds to nothing.
 */
export function centimetres(size: { width: number; height: number }, formatLocale: string, step: 1 | 5 = 1): string {
  const [width, height] = [size.width, size.height].map((mm) => (Math.round(mm / step) * step) / 10);
  const number = new Intl.NumberFormat(formatLocale, { maximumFractionDigits: 1 });
  return width && height ? `${number.format(width)} × ${number.format(height)}` : '';
}
