import { isUsableCredential } from '@insignia/application';
import { createPublicationAdminHttpTransport, type PublicationAdminTransport } from '@insignia/shopify';
import type { createShopCredentials } from '../shop-credentials.ts';

export type AdminCredentials = Parameters<typeof createPublicationAdminHttpTransport>[0]['credentials'];
export type ShopCredentials = Pick<ReturnType<typeof createShopCredentials>, 'acquire' | 'rejected'>;

/**
 * Shopify refuses to show the store's Functions to staff with limited rights. So that one read uses the
 * shop's token, once the staff member's own grant holds for this store; all else stays on theirs, and so
 * does that read while the shop's token can't be used. `shop` takes the shop's lock, so never pass it to a
 * transport that is used under that lock.
 */
export function storeTransport({
  staff,
  owner,
  shop,
  call = (run) => run(),
}: {
  staff: AdminCredentials;
  /** The account owner has every right, so a refusal is about the app. */
  owner: boolean;
  shop: ShopCredentials | null;
  /** Keeps the staff token from being replaced while it is used. */
  call?<T>(run: () => Promise<T>): Promise<T>;
}): PublicationAdminTransport {
  const own = createPublicationAdminHttpTransport({ credentials: staff, staff: !owner });
  async function withShopToken(request: Parameters<PublicationAdminTransport['execute']>[0]) {
    const { shopId, installationGeneration } = request.tenant;
    const scope = { shopId, installationGeneration };
    const held = await staff.acquire(scope);
    if (!shop || !isUsableCredential(held, Date.now())) return null;
    const credential = await shop.acquire(scope).catch(() => ({ kind: 'inactive' as const }));
    if (!isUsableCredential(credential, Date.now()) || credential.shopDomain !== held.shopDomain) return null;
    const answer = await createPublicationAdminHttpTransport({
      credentials: { acquire: async () => credential },
    }).execute(request);
    if (answer.status !== 401) return answer;
    // Not awaited: it may refresh the token, and this read goes on without it.
    if (credential.credentialVersion !== undefined)
      void shop.rejected({ ...scope, credentialVersion: credential.credentialVersion }).catch(() => {});
    return null;
  }
  return {
    execute: async (request, beforeSend) =>
      (shop && request.operation === 'function_ownership' && (await withShopToken(request))) ||
      call(() => own.execute(request, beforeSend)),
  };
}
