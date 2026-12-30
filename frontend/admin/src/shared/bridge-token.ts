/** Expiry is only a client-side scheduling hint. The backend still verifies every
 * signature, expiry, staff permission and installation binding. */
export function needsRenewal(token: string, minimumValidityMs: number): boolean {
  try {
    const body = token.split('.')[1];
    if (!body) return false;
    const payload: unknown = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')));
    if (!payload || typeof payload !== 'object' || !('exp' in payload)) return false;
    return (
      typeof payload.exp === 'number' &&
      Number.isFinite(payload.exp) &&
      payload.exp * 1000 <= Date.now() + minimumValidityMs
    );
  } catch {
    return false; // Unreadable tokens still require backend validation, never local acceptance.
  }
}

/** A host can briefly return its expired cached token again, so wait for one that lasts the caller's minimum window.
 * The server still enforces expiry. */
export async function readFreshBridgeToken(
  getToken: () => Promise<string>,
  signal: AbortSignal,
  minimumValidityMs = 2000,
): Promise<string> {
  for (;;) {
    signal.throwIfAborted();
    const token = await getToken();
    signal.throwIfAborted();
    if (!needsRenewal(token, minimumValidityMs)) return token;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 250);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
}
