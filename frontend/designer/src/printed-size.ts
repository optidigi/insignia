import { fitSize } from '@insignia/visualizer/fit';
import { useRef } from 'preact/hooks';
import type { useLocale } from './customer-locale';
import type { Artwork, Position } from './model';

type Locale = Pick<ReturnType<typeof useLocale>, 't' | 'formatLocale'>;
type Shape = Pick<Artwork, 'width' | 'height'>;

/** Half centimetres are precise enough for a shopper. "Up to" never promises more than the area holds. */
const halfCentimetres = (mm: number, round: (value: number) => number) => Math.max(1, round(mm / 5)) / 2;

/**
 * The printed size of the artwork at one decoration size, the same as on the production sheet, or the largest
 * possible one without artwork. Empty where the merchant didn't measure the photo.
 */
export function printedSizeText(
  position: Position,
  size: number,
  artwork: Shape | undefined,
  { t, formatLocale }: Locale,
): string {
  const area = position.printAreasMm?.[size];
  if (!area) return '';
  const printed = artwork ? fitSize(area, artwork.width / artwork.height) : area;
  const number = new Intl.NumberFormat(formatLocale);
  // The margin keeps a measured 29.9999 cm at 30.
  const centimetres = (mm: number) =>
    number.format(halfCentimetres(mm, artwork ? Math.round : (value) => Math.floor(value + 0.01)));
  const text = t('customer:positioning.centimeters', {
    dimension: `${centimetres(printed.width)} × ${centimetres(printed.height)}`,
  });
  return artwork ? text : t('customer:artwork.upToSize', { size: text });
}

/**
 * The placement whose printed size changed last. Opening the Designer, adding a placement or another language is no
 * change. Known in the render that shows the new size, so the live text changes once.
 */
export function useChangedPrintedSize(sizes: Readonly<Record<string, string>>, language: string) {
  const last = useRef<{ sizes: typeof sizes; language: string; changed: { id: string } | null }>({
    sizes,
    language,
    changed: null,
  });
  const before = last.current;
  const id = Object.keys(sizes).find((id) => sizes[id] && before.sizes[id] && before.sizes[id] !== sizes[id]);
  const changed = before.language !== language ? null : id ? { id } : before.changed;
  last.current = { sizes, language, changed };
  return changed;
}
