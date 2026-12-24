import { centimetres, fitSize } from '@insignia/visualizer/fit';
import { useRef } from 'preact/hooks';
import type { useLocale } from './customer-locale';
import type { Artwork, Position } from './model';

type Locale = Pick<ReturnType<typeof useLocale>, 't' | 'formatLocale'>;
type Shape = Pick<Artwork, 'width' | 'height'>;

/**
 * The printed size of the artwork at one decoration size, the same as on the production sheet, or the largest
 * possible one without artwork. Half centimetres are precise enough for a shopper. Empty where the merchant didn't
 * measure the photo, and for an area that holds less than half a centimetre.
 */
export function printedSizeText(
  position: Position,
  size: number,
  artwork: Shape | undefined,
  { t, formatLocale }: Locale,
): string {
  const area = position.printAreasMm?.[size];
  if (!area) return '';
  // "Up to" never promises more than the area holds. The margin keeps a measured 29.9999 cm at 30.
  const most = (mm: number) => Math.floor(mm / 5 + 0.01);
  const largest = centimetres({ width: most(area.width) * 5, height: most(area.height) * 5 }, formatLocale, 5);
  if (!largest) return '';
  const text = (dimension: string) => t('customer:positioning.centimeters', { dimension });
  if (!artwork) return t('customer:artwork.upToSize', { size: text(largest) });
  const printed = fitSize(area, artwork.width / artwork.height);
  // A side is never more than "Up to" said before the artwork was there.
  const side = (mm: number, areaMm: number) => Math.min(Math.max(1, Math.round(mm / 5)), most(areaMm)) * 5;
  const placed = { width: side(printed.width, area.width), height: side(printed.height, area.height) };
  return text(centimetres(placed, formatLocale, 5));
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
