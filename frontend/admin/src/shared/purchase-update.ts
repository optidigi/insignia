import type { PurchaseView } from '@insignia/contracts';

/** While Shopify is busy an order reads without its names and time zone; the page keeps the last ones it knew. */
export function keepKnownNames(next: PurchaseView, known: PurchaseView | null): PurchaseView {
  if (!known) return next;
  const timeZone = next.timeZone ?? known.timeZone;
  const charged = next.charged ?? (next.orderEditedAt === undefined ? known.charged : undefined);
  return {
    ...next,
    orderName: next.orderName ?? known.orderName,
    lines: next.lines.map((line) => {
      if (line.title) return line;
      const label = known.lines.find((item) => item.orderLineId === line.orderLineId);
      return label ? { ...line, title: label.title, variantTitle: label.variantTitle } : line;
    }),
    ...(timeZone && { timeZone }),
    ...(charged && { charged }),
  };
}

/** Whether a newer read lost artwork or design that is on the screen, or keeps it for a shorter time. */
export function artworkRemoved(shown: PurchaseView, next: PurchaseView): boolean {
  if (next.artworkState === 'ERASED' && shown.artworkState !== 'ERASED') return true;
  const events = new Map(next.artworkEvents.map((event) => [event.eventId, event]));
  if (
    shown.artworkEvents.some((event) => {
      const now = events.get(event.eventId);
      return event.assetId && !event.erasedAt && (!now?.assetId || now.erasedAt);
    })
  )
    return true;
  const sooner = (now: string | null, before: string | null) =>
    !!now && !!before && Date.parse(now) < Date.parse(before);
  return shown.groups.some((group) => {
    const now = next.groups.find((item) => item.index === group.index);
    if (!now || (group.geometry && !now.geometry) || sooner(now.payloadExpiresAt, group.payloadExpiresAt)) return true;
    return group.placements.some((placement) => {
      const current = now.placements.find((item) => item.id === placement.id);
      if (!current) return true;
      if (!placement.currentAssetId || placement.expired) return false;
      if (!current.currentAssetId || current.expired) return true;
      return (
        current.currentAssetId === placement.currentAssetId &&
        sooner(current.currentExpiresAt, placement.currentExpiresAt)
      );
    });
  });
}
