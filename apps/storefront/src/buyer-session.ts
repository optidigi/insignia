/**
 * `localStorage` is shared by every tab, so all tabs act as one buyer session. Only the
 * capability, session ID and expiry are stored: never designs, artwork, URLs or personal data.
 */
export type BuyerSessionGrant = { capability: string; sessionId: string; expiresAt: string };
export type BuyerSessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function sharedBuyerStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

export const proxyBasePattern = /^\/(?:[A-Za-z0-9_-]+\/)*apps\/[a-z0-9-]{1,64}$/;

function buyerSessionKey(proxyBase: string): string {
  return `insignia-buyer-session:${proxyBase.slice(proxyBase.lastIndexOf('/apps/'))}`;
}

export function readBuyerSession(
  storage: BuyerSessionStorage | undefined,
  proxyBase: string,
): BuyerSessionGrant | undefined {
  if (!storage) return undefined;
  const key = buyerSessionKey(proxyBase);
  try {
    const value = JSON.parse(storage.getItem(key) ?? 'null');
    if (value === null) return undefined;
    if (
      typeof value.capability === 'string' &&
      typeof value.sessionId === 'string' &&
      Date.parse(value.expiresAt) > Date.now()
    )
      return { capability: value.capability, sessionId: value.sessionId, expiresAt: value.expiresAt };
  } catch {}
  try {
    storage.removeItem(key);
  } catch {}
  return undefined;
}

export function writeBuyerSession(
  storage: BuyerSessionStorage | undefined,
  proxyBase: string,
  value: BuyerSessionGrant,
): void {
  try {
    storage?.setItem(
      buyerSessionKey(proxyBase),
      JSON.stringify({ capability: value.capability, sessionId: value.sessionId, expiresAt: value.expiresAt }),
    );
  } catch {}
}

export function forgetBuyerSession(storage: BuyerSessionStorage | undefined, proxyBase: string, capability: string) {
  if (readBuyerSession(storage, proxyBase)?.capability !== capability) return;
  try {
    storage?.removeItem(buyerSessionKey(proxyBase));
  } catch {}
}

/**
 * Moves an unexpired per-tab session from `sessionStorage`, so its tab keeps owning the cart. Call
 * under the lock when the shared store is empty.
 */
export function adoptTabSession(storage: BuyerSessionStorage | undefined, proxyBase: string) {
  if (!storage || storage !== sharedBuyerStorage()) return undefined;
  let tab: BuyerSessionStorage;
  try {
    tab = globalThis.sessionStorage;
  } catch {
    return undefined;
  }
  const value = readBuyerSession(tab, proxyBase);
  if (!value) return undefined;
  writeBuyerSession(storage, proxyBase, value);
  try {
    tab.removeItem(buyerSessionKey(proxyBase));
  } catch {}
  return value;
}

export async function withBuyerSessionLock<T>(proxyBase: string, work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'object' ? navigator.locks : undefined;
  return locks ? await locks.request(buyerSessionKey(proxyBase), work) : work();
}
