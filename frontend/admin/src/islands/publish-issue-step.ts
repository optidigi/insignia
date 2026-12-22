import type { PlacementPublicationIssue } from './selected-product-publication.ts';

/** What a publish problem's button opens. `field`: the setting is on the page and is brought into view and focused. */
export type PublishIssueStep =
  | 'choose-image'
  | 'measure-image'
  | 'choose-variant-image'
  | 'check-variant-alignment'
  | 'variant-images'
  | 'add-placement'
  | 'choose-methods'
  | 'set-movement-area'
  | 'review-methods'
  | 'field';

export function publishIssueStep({ key, reason, groupKey }: PlacementPublicationIssue): PublishIssueStep {
  if (groupKey)
    return reason === 'variant-image-required' || reason === 'image-unavailable'
      ? 'choose-variant-image'
      : reason === 'variant-alignment-review'
        ? 'check-variant-alignment'
        : 'variant-images';
  if (key.endsWith('.calibration')) return 'measure-image';
  if (key.endsWith('.imageUrl')) return 'choose-image';
  if (key.endsWith('.placements')) return 'add-placement';
  if (key.endsWith('.methods')) return 'choose-methods';
  if (key.endsWith('.movementRect')) return 'set-movement-area';
  if (key.endsWith('.review')) return 'review-methods';
  return 'field';
}
