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
export type StorefrontTokenStore = {
  read(scope: Scope): Promise<{ granted: boolean; token: string | null; expected: unknown } | null>;
  replace(scope: Scope, input: { token: string | null; expected: unknown }): Promise<'stored' | 'changed' | 'inactive'>;
  claim(scope: Scope, input: { expected: unknown; now: Date }): Promise<'claimed' | 'blocked' | 'changed' | 'inactive'>;
};
export type StorefrontTokenAdmin = {
  list(): Promise<ListedStorefrontToken[] | null>;
  create(): Promise<{ id: string; accessToken: string } | null>;
  remove(id: string): Promise<boolean>;
};

export type MarketDiagnostic = BuyerMarketDiagnostic;
type TokenResult = {
  token: string | null;
  outcome: NonNullable<MarketDiagnostic['token']>;
  probe?: Promise<boolean | null>;
};

/** The whole Market branch waits at most this long. */
const MARKET_BUDGET_MS = 3000;
/** Leaves the Admin checks half of the storefront's 10 s request limit. */
const MARKET_REQUEST_BUDGET_MS = 5000;

export type MarketRequestBudget = { remainingMs: number };
export const createMarketRequestBudget = (): MarketRequestBudget => ({ remainingMs: MARKET_REQUEST_BUDGET_MS });

/**
 * `null`: no Market answer, so the Admin check decides; other Storefront failures throw. Token
 * creation runs under a cross-process lease and reuses or deletes listed tokens, staying under
 * Shopify's 100-token limit.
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
  note?(diagnostic: MarketDiagnostic): void;
  background?(task: Promise<unknown>): void;
  probe?(storefront: StorefrontAccess): Promise<boolean | null>;
}) {
  const clock = deps.clock ?? (() => new Date());
  const budgetMs = deps.budgetMs ?? MARKET_BUDGET_MS;
  const background = deps.background ?? ((task: Promise<unknown>) => void task.catch(() => {}));
  const acquiring = new Map<string, Promise<TokenResult>>();
  const key = (scope: Scope) => `${scope.shopId}\u0000${scope.installationGeneration}`;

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
    // Another writer stored a token since this lease: keep only that one. With none stored, delete
    // nothing.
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
      // Past the budget the request has moved on; the token work above still finished for the next
      // one.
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
        // Diagnostic only: it cannot override a definite stock refusal.
        if (result.kind !== 'observed' || !result.snapshot.variants.some((variant) => variant.available === false))
          await visibility;
        if (typeof seen === 'boolean') diagnostic.seesProducts = seen;
      } catch (error) {
        // The Admin check, which still runs, decides.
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
        } catch {}
      }
    },
  };
}
