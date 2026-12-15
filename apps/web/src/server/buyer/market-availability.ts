import type {
  MarketAvailabilityRead,
  StorefrontAccess,
  VariantAvailabilitySnapshot,
  VariantAvailabilityTarget,
} from '@insignia/shopify';

type Scope = { shopId: string; installationGeneration: string };
/** The credential store's Storefront token methods (`DurableCore['credentials']`). */
export type StorefrontTokenStore = {
  read(scope: Scope): Promise<{ granted: boolean; token: string | null; expected: unknown } | null>;
  replace(scope: Scope, input: { token: string | null; expected: unknown }): Promise<'stored' | 'changed' | 'inactive'>;
};

/** After a failed creation or a fresh token Shopify rejected, this process creates none for the shop this long. */
const CREATE_RETRY_MS = 10 * 60_000;

/**
 * Market availability before quoting (#962): one Storefront read of the selected variants in the buyer's
 * country. Null means "no Market answer": the caller keeps today's shop-wide Admin check unchanged. That is the
 * answer when the shop has not granted `unauthenticated_read_product_listings` (or its credential row says
 * nothing yet), when the stored token cannot be read or none can be created, when Shopify rejects a freshly created token, and when Shopify
 * gives no Market answer (a password-protected Online Store, a variant the token cannot see, throttling).
 * Every other Storefront failure throws and keeps the Admin read's refusal semantics.
 *
 * The token is created lazily, at most once at a time per shop in this process, and stored with
 * compare-and-set; a process that loses the race uses the stored one. A stored token Shopify rejects is
 * replaced once for that request.
 */
export function createMarketAvailability(deps: {
  store: StorefrontTokenStore;
  read(
    target: VariantAvailabilityTarget & { country: string },
    storefront: StorefrontAccess,
  ): Promise<MarketAvailabilityRead>;
  clock?: () => Date;
}) {
  const clock = deps.clock ?? (() => new Date());
  const creating = new Map<string, Promise<string | null>>();
  const blockedUntil = new Map<string, number>();
  const key = (scope: Scope) => `${scope.shopId}\u0000${scope.installationGeneration}`;
  function block(scope: Scope) {
    const now = +clock();
    for (const [shop, until] of blockedUntil) if (until <= now) blockedUntil.delete(shop);
    blockedUntil.set(key(scope), now + CREATE_RETRY_MS);
  }
  function tokenFor(scope: Scope, expected: unknown, createToken: () => Promise<string | null>) {
    const id = key(scope);
    if ((blockedUntil.get(id) ?? 0) > +clock()) return Promise.resolve(null);
    const pending = creating.get(id);
    if (pending) return pending;
    const next = (async () => {
      const created = await createToken().catch(() => null);
      if (!created) {
        block(scope);
        return null;
      }
      const stored = await deps.store.replace(scope, { token: created, expected });
      if (stored === 'stored') return created;
      if (stored === 'inactive') return null;
      // Another writer stored a token since this one was read: use that one.
      return (await deps.store.read(scope))?.token ?? null;
    })()
      .catch(() => null)
      .finally(() => {
        if (creating.get(id) === next) creating.delete(id);
      });
    creating.set(id, next);
    return next;
  }
  return {
    async observe(input: {
      target: VariantAvailabilityTarget & { country: string };
      shopDomain: string;
      createToken: () => Promise<string | null>;
    }): Promise<VariantAvailabilitySnapshot | null> {
      const scope = { shopId: input.target.shopId, installationGeneration: input.target.installationGeneration };
      // A token that cannot be read is no token: the Admin check still decides.
      const stored = await deps.store.read(scope).catch(() => null);
      if (!stored?.granted) return null;
      let token = stored.token;
      let fresh = false;
      if (!token) {
        token = await tokenFor(scope, stored.expected, input.createToken);
        fresh = true;
      }
      for (;;) {
        if (!token) return null;
        const result = await deps.read(input.target, { shopDomain: input.shopDomain, accessToken: token });
        if (result.kind === 'observed') return result.snapshot;
        if (result.kind === 'unanswered') return null;
        if (fresh) {
          block(scope);
          return null;
        }
        // The stored token was revoked: replace it once, then read again.
        token = await tokenFor(scope, stored.expected, input.createToken);
        fresh = true;
      }
    },
  };
}
