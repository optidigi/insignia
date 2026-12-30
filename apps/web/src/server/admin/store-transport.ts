import { isUsableCredential } from '@insignia/application';
import { createPublicationAdminHttpTransport, type PublicationAdminTransport } from '@insignia/shopify';

export type AdminCredentials = Parameters<typeof createPublicationAdminHttpTransport>[0]['credentials'];

/**
 * Shopify refuses to show the store's Functions to staff with limited rights. So that one read uses the
 * shop's token, once the staff member's own grant holds for this store; all else stays on theirs. `shop`
 * takes the shop's lock, so never pass it to a transport that is used under that lock.
 */
export function storeTransport({
  staff,
  shop,
  call = (run) => run(),
}: {
  staff: AdminCredentials;
  shop: AdminCredentials | null;
  /** Keeps the staff token from being replaced while it is used. */
  call?<T>(run: () => Promise<T>): Promise<T>;
}): PublicationAdminTransport {
  const own = createPublicationAdminHttpTransport({ credentials: staff, staff: true });
  const functions =
    shop &&
    createPublicationAdminHttpTransport({
      credentials: {
        async acquire(input) {
          const held = await staff.acquire(input);
          if (!isUsableCredential(held, Date.now())) return { kind: 'inactive' };
          const credential = await shop.acquire(input);
          return credential.kind === 'usable' && credential.shopDomain !== held.shopDomain
            ? { kind: 'inactive' }
            : credential;
        },
      },
    });
  return {
    execute: (request, beforeSend) =>
      functions && request.operation === 'function_ownership'
        ? functions.execute(request)
        : call(() => own.execute(request, beforeSend)),
  };
}
