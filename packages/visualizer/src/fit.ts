/** Artwork fills its area as far as its shape allows: in every preview, on the production sheet and in the Designer. */
export function fitSize(area: { width: number; height: number }, aspectRatio: number) {
  const width = Math.min(area.width, area.height * aspectRatio);
  return { width, height: width / aspectRatio };
}
