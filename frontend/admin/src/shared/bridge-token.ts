function tokenPayload(token: string): object {
  try {
    const payload: unknown = JSON.parse(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/')));
    return payload && typeof payload === 'object' ? payload : {};
  } catch {
    return {}; // Unreadable tokens still require backend validation, never local acceptance.
  }
}

/** Unverified: only to tell one person's notes from another's. */
export function tokenPerson(token: string): string {
  const payload = tokenPayload(token);
  return 'sub' in payload ? String(payload.sub) : '';
}

/** Expiry is only a client-side scheduling hint. The backend still verifies every
 * signature, expiry, staff permission and installation binding. */
export function needsRenewal(token: string, minimumValidityMs: number): boolean {
  const payload = tokenPayload(token);
  return (
    'exp' in payload &&
    typeof payload.exp === 'number' &&
    Number.isFinite(payload.exp) &&
    payload.exp * 1000 <= Date.now() + minimumValidityMs
  );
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
