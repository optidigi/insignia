/** Artwork fills its area as far as its shape allows: in every preview, on the production sheet and in the Designer. */
export function fitSize(area: { width: number; height: number }, aspectRatio: number) {
  const width = Math.min(area.width, area.height * aspectRatio);
  return { width, height: width / aspectRatio };
}

/**
 * A printed size in centimetres, "4.8 × 4.1", from millimetres. Merchants read the production sheet's whole millimetres;
 * shoppers read steps of five. Empty when a side rounds to nothing.
 */
export function centimetres(
  size: { width: number; height: number },
  formatLocale: string,
  step: 1 | 5 = 1,
  round: (steps: number) => number = Math.round,
): string {
  const [width, height] = [size.width, size.height].map((mm) => (round(mm / step) * step) / 10);
  const number = new Intl.NumberFormat(formatLocale, { maximumFractionDigits: 1 });
  return width && height ? `${number.format(width)} × ${number.format(height)}` : '';
}
