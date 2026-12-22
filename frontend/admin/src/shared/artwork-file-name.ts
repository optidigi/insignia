import type { PurchaseGroup, PurchaseView } from '@insignia/contracts';
import { productionOrderName } from './production-sheet.ts';

/** Text as part of a file name on every system; `fallback` for nothing usable. Whole characters are kept. */
export function fileNamePart(value: string): string {
  const safe = value
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}/\\:*?"<>|]/gu, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...safe].slice(0, 64).join('') || 'unnamed';
}

/** The product a design is named after in files; not translated, so files keep their names in every language. */
export function designProductName(purchase: Pick<PurchaseView, 'lines'>, group: PurchaseGroup): string {
  return purchase.lines.find((line) => line.productId === group.productId)?.title ?? 'Product';
}

/** The names of one artwork file, without its extension: in the ZIP `design` is the folder and `placement` the file.
 * A file that a design uses at several placements is delivered once and names them all: "P1-Back + P2-Left chest". */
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
    // Numbers alone once the names no longer fit in a file name.
    placement: [...named].length > 100 ? shared.map(({ number }) => number).join('+') : named,
  };
}

/** Where one original is requested, naming the file as the ZIP does: "1001-01-T-shirt-P1-Left chest". An artwork whose
 * design is no longer known gets the server's own name. Only the file to produce now has exactly the ZIP's name: any other
 * one ends in its attached version ("-v2") or else the start of its ID, so that nobody prints the wrong file. */
export function artworkDownloadPath(
  purchase: PurchaseView,
  assetId: string,
  group: PurchaseGroup | undefined,
  placement: PurchaseGroup['placements'][number] | undefined,
  version?: number,
): string {
  const path = `/api/purchases/v1/${encodeURIComponent(purchase.purchaseId)}/artwork/${encodeURIComponent(assetId)}/download`;
  if (!group || !placement) return path;
  const names = artworkFileNames(purchase, group, assetId, placement);
  const order = fileNamePart(productionOrderName(purchase)).replace(/^#+/, '');
  const other = assetId === placement.currentAssetId ? '' : version ? `-v${version}` : `-${assetId.slice(0, 8)}`;
  return `${path}?name=${encodeURIComponent(`${order}-${names.design}-${names.placement}${other}`)}`;
}
