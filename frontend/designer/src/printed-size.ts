import { centimetres, fitSize } from '@insignia/visualizer/fit';
import { useRef } from 'preact/hooks';
import type { useLocale } from './customer-locale';
import type { Artwork, Position } from './model';

type Locale = Pick<ReturnType<typeof useLocale>, 't' | 'formatLocale'>;
type Shape = Pick<Artwork, 'width' | 'height'>;

export function printedSizeText(
  position: Position,
  size: number,
  artwork: Shape | undefined,
  { t, formatLocale }: Locale,
): string {
  const area = position.printAreasMm?.[size];
  if (!area) return '';
  // "Up to" never promises more than the area holds; the margin keeps a measured 29.9999 cm at 30.
  const most = (mm: number) => Math.floor(mm / 5 + 0.01);
  const largest = centimetres({ width: most(area.width) * 5, height: most(area.height) * 5 }, formatLocale, 5);
  if (!largest) return '';
  const text = (dimension: string) => t('customer:positioning.centimeters', { dimension });
  if (!artwork) return t('customer:artwork.upToSize', { size: text(largest) });
  const printed = fitSize(area, artwork.width / artwork.height);
  const side = (mm: number, areaMm: number) => Math.min(Math.max(1, Math.round(mm / 5)), most(areaMm)) * 5;
  const placed = { width: side(printed.width, area.width), height: side(printed.height, area.height) };
  return text(centimetres(placed, formatLocale, 5));
}

/** Known in the render that shows the new size, so the live text changes once. */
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
