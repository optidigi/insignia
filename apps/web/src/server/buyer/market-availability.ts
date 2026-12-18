import type { BuyerMarketDiagnostic } from '@insignia/observability';
import {
  type ListedStorefrontToken,
  type MarketAvailabilityRead,
  type StorefrontAccess,
  VariantAvailabilityError,
  type VariantAvailabilitySnapshot,
  type VariantAvailabilityTarget,
} from '@insignia/shopify';

type Scope = { shopId: string; installationGeneration: string };
/** The credential store's Storefront token methods (`DurableCore['credentials']`). */
export type StorefrontTokenStore = {
  read(scope: Scope): Promise<{ granted: boolean; token: string | null; expected: unknown } | null>;
  replace(scope: Scope, input: { token: string | null; expected: unknown }): Promise<'stored' | 'changed' | 'inactive'>;
  /** The cross-process creation lease: 10 minutes apart, at most 5 a UTC day per installation. */
  claim(scope: Scope, input: { expected: unknown; now: Date }): Promise<'claimed' | 'blocked' | 'changed' | 'inactive'>;
};
/** The installation's own Storefront tokens at Shopify, through its offline Admin credential. */
export type StorefrontTokenAdmin = {
  list(): Promise<ListedStorefrontToken[] | null>;
  create(): Promise<{ id: string; accessToken: string } | null>;
  remove(id: string): Promise<boolean>;
};

export type MarketDiagnostic = BuyerMarketDiagnostic;
type TokenResult = {
  token: string | null;
  outcome: NonNullable<MarketDiagnostic['token']>;
  /** For a token this process just created or reused: whether it sees any product (null: no answer). */
  probe?: Promise<boolean | null>;
};

/** The whole Market branch (store reads, token work, Storefront reads) waits at most this long. */
const MARKET_BUDGET_MS = 3000;
/**
 * The Market branches of one stock check, which reads its products one after another, wait at most this long
 * together. It leaves the Admin checks half of the storefront's 10 s request limit.
 */
const MARKET_REQUEST_BUDGET_MS = 5000;

/** What is left of one stock check's Market time. Create one per check; never share it between requests. */
export type MarketRequestBudget = { remainingMs: number };
export const createMarketRequestBudget = (): MarketRequestBudget => ({ remainingMs: MARKET_REQUEST_BUDGET_MS });

/**
 * Market availability before quoting (#962): a Storefront read of the selected variants in the buyer's country.
 * Null means "no Market answer": the caller keeps today's shop-wide Admin check unchanged. That is the answer
 * when the shop has not granted `unauthenticated_read_product_listings` (or its credential row says nothing yet),
 * when the token store cannot be read, when no token can be had, when Shopify rejects a token obtained for this
 * request, when Shopify gives no Market answer (a password-protected Online Store, a variant the token cannot
 * see, throttling), when the Storefront API is unavailable (5xx, network, timeout, a GraphQL internal error),
 * and when the branch outlasts its 3 s budget. With a `requestBudget`, a product that outlasts its budget also ends
 * the Market branch for the products after it: each of them gets the Admin check at once. Any other Storefront
 * failure (a malformed or foreign answer, an unexplained 400) throws and keeps the Admin read's refusal semantics.
 *
 * A token is created only under the store's cross-process lease, and Shopify's list of the app's tokens is read
 * first: a listed one with the product scope is reused, and the others are deleted after the token is stored,
 * so a shop never nears Shopify's 100-token limit. A stored token Shopify rejects is replaced once for that
 * request and deleted. Token work is shared by concurrent requests in this process and finishes after the
 * budget, so the next request can use its token.
 */
export function createMarketAvailability(deps: {
  store: StorefrontTokenStore;
  read(
    target: VariantAvailabilityTarget & { country: string },
    storefront: StorefrontAccess,
    signal: AbortSignal,
  ): Promise<MarketAvailabilityRead>;
  clock?: () => Date;
  budgetMs?: number;
  /** Records the outcome for the request's diagnostics. */
  note?(diagnostic: MarketDiagnostic): void;
  /** Runs token deletions off the purchase path. */
  background?(task: Promise<unknown>): void;
  /** Whether a token sees any product, read once for each token this process creates or reuses. */
  probe?(storefront: StorefrontAccess): Promise<boolean | null>;
}) {
  const clock = deps.clock ?? (() => new Date());
  const budgetMs = deps.budgetMs ?? MARKET_BUDGET_MS;
  const background = deps.background ?? ((task: Promise<unknown>) => void task.catch(() => {}));
  const acquiring = new Map<string, Promise<TokenResult>>();
  const key = (scope: Scope) => `${scope.shopId}\u0000${scope.installationGeneration}`;

  /** Deletes the listed tokens that are not `keep`, off the purchase path. */
  function cleanUp(
    admin: StorefrontTokenAdmin,
    tokens: readonly { id: string; accessToken: string }[],
    keep: string | null,
  ) {
    const stale = tokens.filter((token) => token.accessToken !== keep);
    if (stale.length) background(Promise.allSettled(stale.map((token) => admin.remove(token.id).catch(() => false))));
  }

  async function acquire(
    scope: Scope,
    expected: unknown,
    rejected: string | null,
    admin: StorefrontTokenAdmin,
    shopDomain: string,
  ): Promise<TokenResult> {
    const lease = await deps.store.claim(scope, { expected, now: clock() });
    if (lease === 'inactive') return { token: null, outcome: 'inactive' };
    if (lease === 'blocked') return { token: null, outcome: 'blocked' };
    if (lease === 'changed') {
      const current = (await deps.store.read(scope))?.token ?? null;
      return current && current !== rejected
        ? { token: current, outcome: 'lost_race' }
        : { token: null, outcome: 'blocked' };
    }
    const listed = (await admin.list().catch(() => null)) ?? [];
    const reusable = listed
      .filter((token) => token.productScope && token.accessToken !== rejected)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    const chosen = reusable ?? (await admin.create().catch(() => null));
    if (!chosen) {
      // Listed tokens without the scope, or the rejected one, are no use to anyone.
      cleanUp(admin, listed, null);
      return { token: null, outcome: 'create_failed' };
    }
    const outcome = reusable ? 'reused' : 'created';
    const stored = await deps.store.replace(scope, { token: chosen.accessToken, expected });
    if (stored === 'stored') {
      cleanUp(admin, listed, chosen.accessToken);
      const probe = deps.probe?.({ shopDomain, accessToken: chosen.accessToken }).catch(() => null);
      return { token: chosen.accessToken, outcome, ...(probe ? { probe } : {}) };
    }
    // Another writer stored a token since this lease was taken (or the installation ended): keep only that one.
    // With none stored now, delete nothing: the next writer may store one of the listed tokens.
    const current = stored === 'changed' ? ((await deps.store.read(scope))?.token ?? null) : null;
    if (current) cleanUp(admin, [...listed, ...(reusable ? [] : [chosen])], current);
    if (stored === 'inactive' || !current || current === rejected)
      return { token: null, outcome: stored === 'inactive' ? 'inactive' : 'blocked' };
    return { token: current, outcome: 'lost_race' };
  }

  function tokenFor(
    scope: Scope,
    expected: unknown,
    rejected: string | null,
    admin: StorefrontTokenAdmin,
    shopDomain: string,
  ) {
    const id = key(scope);
    const pending = acquiring.get(id);
    if (pending) return pending;
    const next = acquire(scope, expected, rejected, admin, shopDomain)
      .catch((): TokenResult => ({ token: null, outcome: 'create_failed' }))
      .finally(() => {
        if (acquiring.get(id) === next) acquiring.delete(id);
      });
    acquiring.set(id, next);
    return next;
  }

  async function run(
    input: { target: VariantAvailabilityTarget & { country: string }; shopDomain: string; admin: StorefrontTokenAdmin },
    signal: AbortSignal,
    diagnostic: MarketDiagnostic,
  ): Promise<VariantAvailabilitySnapshot | null> {
    const scope = { shopId: input.target.shopId, installationGeneration: input.target.installationGeneration };
    let stored: Awaited<ReturnType<StorefrontTokenStore['read']>>;
    try {
      stored = await deps.store.read(scope);
    } catch {
      diagnostic.market = 'store_unavailable';
      return null;
    }
    if (!stored?.granted) {
      diagnostic.market = 'no_scope';
      return null;
    }
    let token = stored.token;
    let fresh = false;
    let probe: Promise<boolean | null> | undefined;
    if (token) diagnostic.token = 'stored';
    else {
      const acquired = await tokenFor(scope, stored.expected, null, input.admin, input.shopDomain);
      diagnostic.token = acquired.outcome;
      token = acquired.token;
      probe = acquired.probe;
      fresh = acquired.outcome !== 'lost_race';
    }
    for (;;) {
      // Past the budget the request has moved on; token work above still finished for the next request.
      if (signal.aborted) return null;
      if (!token) {
        diagnostic.market = 'no_token';
        return null;
      }
      let result: MarketAvailabilityRead;
      try {
        let seen: boolean | null | undefined;
        const visibility = probe?.then((value) => {
          seen = value;
        });
        result = await deps.read(input.target, { shopDomain: input.shopDomain, accessToken: token }, signal);
        // The visibility probe is diagnostic and cannot override a definite stock refusal.
        if (result.kind !== 'observed' || !result.snapshot.variants.some((variant) => variant.available === false))
          await visibility;
        if (typeof seen === 'boolean') diagnostic.seesProducts = seen;
      } catch (error) {
        // The Storefront API is down or unreachable: the Admin check, which still runs, decides as before.
        if (error instanceof VariantAvailabilityError && error.kind === 'provider_unavailable') {
          diagnostic.market = 'provider_unavailable';
          return null;
        }
        throw error;
      }
      if (result.kind === 'observed') {
        diagnostic.market = result.outsideMarket ? 'outside_market' : 'answered';
        return result.snapshot;
      }
      if (result.kind === 'unanswered') {
        diagnostic.market = result.reason;
        return null;
      }
      if (fresh) {
        diagnostic.market = 'token_rejected';
        return null;
      }
      // The stored token was revoked: replace it once, then read again.
      const acquired = await tokenFor(scope, stored.expected, token, input.admin, input.shopDomain);
      diagnostic.token = acquired.outcome;
      token = acquired.token;
      probe = acquired.probe;
      fresh = true;
    }
  }

  return {
    async observe(input: {
      target: VariantAvailabilityTarget & { country: string };
      shopDomain: string;
      admin: StorefrontTokenAdmin;
      requestBudget?: MarketRequestBudget;
    }): Promise<VariantAvailabilitySnapshot | null> {
      const { requestBudget } = input;
      const allowedMs = Math.min(budgetMs, requestBudget?.remainingMs ?? budgetMs);
      const started = performance.now();
      const diagnostic: MarketDiagnostic = { market: 'failed' };
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<'budget'>((resolve) => {
        timer = setTimeout(() => {
          resolve('budget');
          controller.abort();
        }, allowedMs);
      });
      try {
        if (allowedMs <= 0) {
          diagnostic.market = 'budget';
          return null;
        }
        const result = await Promise.race([run(input, controller.signal, diagnostic), budget]);
        if (result === 'budget') {
          diagnostic.market = 'budget';
          if (requestBudget) requestBudget.remainingMs = 0;
          return null;
        }
        return result;
      } catch (error) {
        diagnostic.market = 'failed';
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        if (requestBudget) requestBudget.remainingMs -= performance.now() - started;
        try {
          deps.note?.({ ...diagnostic });
        } catch {
          /* Diagnostics cannot change the answer. */
        }
      }
    },
  };
}
