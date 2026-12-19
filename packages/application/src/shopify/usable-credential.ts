/** A Shopify credential must stay valid this much longer to be used, so no request outlives its token. */
export const CREDENTIAL_MARGIN_MS = 30_000;

/** A shop's permanent domain: one DNS label under myshopify.com. */
export const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;

export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** A token or client secret that can be stored, and sent in a header. */
export function isCredentialText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !hasControlCharacters(value);
}

type UsableCredential = { kind: 'usable'; shopDomain: string; accessToken: string; accessExpiresAt: Date };

/** A `usable` credential with a real shop, token and expiry; it may have expired. */
export function isWellFormedCredential<T extends { kind: string }>(
  credential: T,
): credential is Extract<T, { kind: 'usable' }> {
  if (credential.kind !== 'usable') return false;
  const { shopDomain, accessToken, accessExpiresAt } = credential as unknown as UsableCredential;
  return (
    SHOP_DOMAIN.test(shopDomain) &&
    isCredentialText(accessToken) &&
    accessExpiresAt instanceof Date &&
    Number.isFinite(accessExpiresAt.getTime())
  );
}

/**
 * Whether an acquired credential can be sent to its shop now; callers refuse with their own error.
 * `nowMs` is trusted to be a real time: a caller with an injected clock checks that itself.
 */
export function isUsableCredential<T extends { kind: string }>(
  credential: T,
  nowMs: number,
): credential is Extract<T, { kind: 'usable' }> {
  return (
    isWellFormedCredential(credential) &&
    !((credential as unknown as UsableCredential).accessExpiresAt.getTime() <= nowMs + CREDENTIAL_MARGIN_MS)
  );
}
