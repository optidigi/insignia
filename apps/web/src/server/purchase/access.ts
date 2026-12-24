import type { AdminActor } from '../admin/contracts.js';
/** Verified online actor grants used by the retained order read boundary. Product edit rights confer no access. */
export function canReadPurchaseRecords(
  actor: Pick<AdminActor, 'canReadOrders' | 'canReadArtwork' | 'expiresAtMs'>,
  now = Date.now(),
): boolean {
  return actor.canReadOrders === true && actor.canReadArtwork === true && actor.expiresAtMs > now;
}
/** Customer privacy requests stay with the store owner. */
export function canReadPrivacyRecords(
  actor: Pick<AdminActor, 'isAccountOwner' | 'canReadOrders' | 'canReadArtwork' | 'expiresAtMs'>,
  now = Date.now(),
): boolean {
  return actor.isAccountOwner === true && canReadPurchaseRecords(actor, now);
}
