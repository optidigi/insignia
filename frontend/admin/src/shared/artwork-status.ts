import type { PurchaseView } from '@insignia/contracts';
import { nothingToMake } from './purchase-remaining.ts';

export type ArtworkStatus = 'needed' | 'complete' | 'unavailable' | 'checking';
export type ArtworkFilter = Exclude<ArtworkStatus, 'checking'> | 'all';

export function parseArtworkFilter(value: string | null): ArtworkFilter {
  if (value === 'complete' || value === 'READY' || value === 'ARTWORK_LOCKED') return 'complete';
  if (value === 'needed' || value === 'PENDING_ARTWORK') return 'needed';
  if (value === 'unavailable' || value === 'ERASED') return 'unavailable';
  return 'all';
}

/** No lines means not matched to a design; erasure, uninstall or retention can remove detail. The list query's
 * `unavailable` filter uses the same rule. */
function artworkUnavailable(purchase: PurchaseView, now = Date.now()): boolean {
  return (
    purchase.lines.length === 0 ||
    (!purchase.groups.some((group) => Date.parse(group.payloadExpiresAt) > now) &&
      (purchase.groups.length > 0 || purchase.artworkState === 'ERASED' || purchase.artworkState === 'ARTWORK_LOCKED'))
  );
}

export function artworkStatus(purchase: PurchaseView, now = Date.now()): ArtworkStatus {
  if (purchase.beingMatched) return 'checking';
  if (artworkUnavailable(purchase, now)) return 'unavailable';
  return purchase.lines.length > 0 &&
    purchase.groups.length > 0 &&
    purchase.groups.every(
      (group) =>
        Date.parse(group.payloadExpiresAt) > now &&
        group.placements.length > 0 &&
        (nothingToMake(group.variants) ||
          group.placements.every(
            (placement) =>
              placement.currentAssetId &&
              !placement.expired &&
              placement.currentExpiresAt &&
              Date.parse(placement.currentExpiresAt) > now,
          )),
    )
    ? 'complete'
    : 'needed';
}

export function missingDesigns(purchase: PurchaseView, now = Date.now()) {
  if (
    purchase.lines.length > 0 &&
    artworkStatus(purchase, now) === 'unavailable' &&
    (purchase.groups.length === 0 || purchase.artworkState === 'ERASED')
  )
    return purchase.erasedByUninstall
      ? 'erasedByUninstall'
      : purchase.recordedWithoutDesign
        ? 'recordedWithoutDesign'
        : 'erasedUnavailable';
  if (purchase.lines.length > 0 && purchase.groups.length > 0) return null;
  return purchase.beingMatched ? 'beingMatched' : 'customizationUnavailable';
}

/** Not while the next read can still match the order to its design. */
export function needsReview(purchase: Pick<PurchaseView, 'exceptions' | 'beingMatched'>): boolean {
  return purchase.exceptions.length > 0 && !purchase.beingMatched;
}

export function orderMethods(
  purchase: PurchaseView,
  now = Date.now(),
  unavailableLabel = 'Method unavailable',
): string[] | null {
  const methods = new Set<string>();
  let missing = false;
  for (const group of purchase.groups)
    for (const placement of group.placements) {
      if (!(Date.parse(group.payloadExpiresAt) > now)) {
        missing = true;
        continue;
      }
      const name = group.presentation?.labels.methods?.[placement.methodId]?.trim();
      if (name) methods.add(name);
      else missing = true;
    }
  if (missing || (!purchase.groups.length && artworkUnavailable(purchase, now))) methods.add(unavailableLabel);
  return methods.size ? [...methods] : null;
}
