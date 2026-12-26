import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import { productionOrderName } from './production-sheet.ts';

export function fileNamePart(value: string): string {
  const safe = value
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}/\\:*?"<>|]/gu, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...safe].slice(0, 64).join('') || 'unnamed';
}

/** Not translated, so files keep their names in every language. */
export function designProductName(purchase: Pick<PurchaseView, 'lines'>, group: PurchaseGroup): string {
  return purchase.lines.find((line) => line.productId === group.productId)?.title ?? 'Product';
}

export function artworkFileNames(
  purchase: Pick<PurchaseView, 'groups' | 'lines'>,
  group: PurchaseGroup,
  assetId: string | null,
  placement: PurchaseGroup['placements'][number],
): { design: string; placement: string } {
  const designNumber = String(purchase.groups.indexOf(group) + 1).padStart(2, '0');
  const shared = group.placements.flatMap((candidate, index) => {
    if (candidate !== placement && (placement.currentAssetId !== assetId || candidate.currentAssetId !== assetId))
      return [];
    const label = group.presentation?.labels.placements?.[candidate.id] ?? `Placement ${index + 1}`;
    return [{ number: `P${index + 1}`, label: fileNamePart(label) }];
  });
  const named = shared.map(({ number, label }) => `${number}-${label}`).join(' + ');
  return {
    design: `${designNumber}-${fileNamePart(designProductName(purchase, group))}`,
    placement: [...named].length > 100 ? shared.map(({ number }) => number).join('+') : named,
  };
}

/** The server refuses a place that was changed there since the page read the order. */
export const artworkPlace = (group: PurchaseGroup, placement: PurchaseGroup['placements'][number]) =>
  `place=${group.index}:${encodeURIComponent(placement.id)}`;

/** Only the file to produce now has exactly the ZIP's name; others get a version or ID suffix, so that nobody prints
 * the wrong file. */
export function artworkDownloadPath(
  purchase: PurchaseView,
  assetId: string,
  group: PurchaseGroup | undefined,
  placement: PurchaseGroup['placements'][number] | undefined,
  version?: number,
): string {
  const path = `/api/purchases/v1/${encodeURIComponent(purchase.purchaseId)}/artwork/${encodeURIComponent(assetId)}/download`;
  if (!group || !placement) return `${path}?history=1`;
  const names = artworkFileNames(purchase, group, assetId, placement);
  const order = fileNamePart(productionOrderName(purchase)).replace(/^#+/, '');
  const other = assetId === placement.currentAssetId ? '' : version ? `-v${version}` : `-${assetId.slice(0, 8)}`;
  const use =
    version === undefined && assetId === placement.currentAssetId ? artworkPlace(group, placement) : 'history=1';
  return `${path}?name=${encodeURIComponent(`${order}-${names.design}-${names.placement}${other}`)}&${use}`;
}
