import { lowResolution } from '@insignia/visualizer/fit';
import type { useLocale } from './customer-locale';
import type { Artwork, Position, Print } from './model';

type BlurryPlacement = {
  id: string;
  name: string;
  artworkId: string | null;
  /** The pixels an image of this shape needs for a sharp print at the chosen size. */
  needed: { width: number; height: number };
};

/** The placements whose image is clearly too small for the chosen size, as the merchant's order page judges it. */
export function blurryPlacements(
  prints: readonly Print[],
  artworks: readonly Artwork[],
  positionFor: (id: string) => Position,
): BlurryPlacement[] {
  return prints.flatMap((print) => {
    const pixels = artworks.find((artwork) => artwork.id === print.artworkId)?.pixels;
    const position = positionFor(print.id);
    const needed = lowResolution(pixels, position.printAreasMm?.[print.size]);
    return needed ? [{ id: print.id, name: position.name, artworkId: print.artworkId, needed }] : [];
  });
}

type Locale = Pick<ReturnType<typeof useLocale>, 't' | 'formatLocale'>;

export function printQualityMessage({ needed }: Pick<BlurryPlacement, 'needed'>, { t, formatLocale }: Locale): string {
  const number = new Intl.NumberFormat(formatLocale);
  return t('customer:artwork.printQualityPixels', {
    width: number.format(needed.width),
    height: number.format(needed.height),
  });
}

/** One note per image, naming its placements. The pixels are those of its largest size: enough for all. */
export function printQualityNotes(blurry: readonly BlurryPlacement[], locale: Locale): string[] {
  const notes = new Map<string | null, { names: string[]; largest: BlurryPlacement }>();
  for (const placement of blurry) {
    const note = notes.get(placement.artworkId);
    if (!note) notes.set(placement.artworkId, { names: [placement.name], largest: placement });
    else {
      note.names.push(placement.name);
      if (placement.needed.width > note.largest.needed.width) note.largest = placement;
    }
  }
  return [...notes.values()].map(({ names, largest }) => placementNote(names.join(', '), largest, locale));
}

const placementNote = (positionName: string, placement: BlurryPlacement, locale: Locale) =>
  locale.t('customer:artwork.placementMessage', { positionName, message: printQualityMessage(placement, locale) });

/** What is said aloud: the label, then each placement with its own pixels, so every note that changes is said. */
export function printQualityAnnouncement(blurry: readonly BlurryPlacement[], locale: Locale): string {
  return blurry.length
    ? `${locale.t('customer:artwork.lowResolution')}. ${blurry.map((item) => placementNote(item.name, item, locale)).join(' ')}`
    : '';
}
