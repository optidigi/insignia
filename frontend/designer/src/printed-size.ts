import { useEffect, useRef, useState } from 'preact/hooks';
import type { useLocale } from './customer-locale';
import type { Artwork, Position } from './model';

type Locale = Pick<ReturnType<typeof useLocale>, 't' | 'formatLocale'>;
type Shape = Pick<Artwork, 'width' | 'height'>;

/** Half centimetres are precise enough for a shopper. "Up to" never promises more than the area holds. */
const halfCentimetres = (mm: number, round: (value: number) => number) => Math.max(1, round(mm / 5)) / 2;

/**
 * As `fitSize` of `@insignia/visualizer/geometry`, which the production sheet uses; the check compares them. Importing
 * it here would split the files that open the Designer.
 */
function fitted(area: Shape, artwork: Shape): Shape {
  const ratio = artwork.width / artwork.height;
  const width = Math.min(area.width, area.height * ratio);
  return { width, height: width / ratio };
}

/**
 * The printed size of the artwork at one decoration size, the same as on the production sheet, or the largest
 * possible one without artwork. Empty unless the product's real sizes are known.
 */
export function printedSizeText(
  position: Position,
  size: number,
  artwork: Shape | undefined,
  { t, formatLocale }: Locale,
): string {
  const area = position.printAreasMm?.[size];
  if (!area || !position.printedSizeKnown) return '';
  const printed = artwork ? fitted(area, artwork) : area;
  const number = new Intl.NumberFormat(formatLocale);
  // The margin keeps a measured 29.9999 cm at 30.
  const centimetres = (mm: number) =>
    number.format(halfCentimetres(mm, artwork ? Math.round : (value) => Math.floor(value + 0.01)));
  const text = t('customer:positioning.centimeters', {
    dimension: `${centimetres(printed.width)} × ${centimetres(printed.height)}`,
  });
  return artwork ? text : t('customer:artwork.upToSize', { size: text });
}

/** The placement whose printed size changed last. Opening the Designer or adding a placement is no change. */
export function useChangedPrintedSize(sizes: Readonly<Record<string, string>>, language: string) {
  const previous = useRef({ sizes, language });
  const [changed, setChanged] = useState<{ id: string } | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = { sizes, language };
    if (before.language !== language) return;
    const id = Object.keys(sizes).find((id) => sizes[id] && before.sizes[id] && before.sizes[id] !== sizes[id]);
    if (id) setChanged({ id });
  }, [JSON.stringify(sizes), language]);
  return changed;
}
