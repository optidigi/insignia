import { CREDENTIAL_MARGIN_MS } from '@insignia/application';
import type { AdminAuthenticationStage, AdminProviderDiagnosticCode } from '@insignia/observability';
import { AdminOnlineIdentityError, INSTALLATION_READ_BUDGET_MS, MIN_INSTALLATION_ATTEMPT_MS } from '@insignia/shopify';
import type { AdminActor } from './contracts.js';

interface VerifiedAdminIdentity {
  shop: string;
  staffId: string;
  sessionId: string;
  expiresAtMs: number;
}
export interface OnlineAdminGrant {
  accountOwner?: boolean;
  shop: string;
  staffId: string;
  expiresAtMs: number;
  appScopes: string[];
  userScopes: string[];
}
export interface AdminInstallation {
  shop: string;
  shopId: string;
  installationId: string;
  trustedInstallationId: string;
  tenantShopId: string;
  installationGeneration: string;
  active: boolean;
  grantedScopes: string[];
  ianaTimezone?: string;
}
export interface AdminIdentityPort<G extends OnlineAdminGrant = OnlineAdminGrant> {
  /** The adapter verifies the JWT's signature, audience, issuer and expiry. */
  verifySessionToken(token: string): Promise<VerifiedAdminIdentity>;
  /** The exchange must bind the grant's staff and shop to that identity. */
  exchangeOnlineGrant(token: string, identity: VerifiedAdminIdentity): Promise<G>;
  /**
   * `budgetMs`: the request's remaining installation read budget. `background`: a refresh-ahead
   * read, which reports its own outcome.
   */
  readInstallation(grant: G, budgetMs?: number, options?: { background?: boolean }): Promise<AdminInstallation>;
  /**
   * A reused observation is valid only while this confirms it against the database. Without this
   * port nothing is reused.
   */
  confirmInstallation?(installation: AdminInstallation): Promise<boolean>;
}

/** Exposes only a fixed stage and bounded provider code, never database or provider messages. */
export class AdminInstallationReconciliationError extends Error {
  readonly stage:
    | 'TENANT_READ_FAILED'
    | 'CURRENT_INSTALLATION_READ_FAILED'
    | 'TENANT_NOT_FOUND_OR_SHOP_ID_MISMATCH'
    | 'INSTALLATION_BOOTSTRAP_IDENTITY_MISMATCH'
    | 'INSTALLATION_BOOTSTRAP_STALE_STATE'
    | 'INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED'
    | 'INSTALLATION_BOOTSTRAP_WRITE_FAILED'
    | 'UNINSTALL_ENROLLMENT_FAILED';
  readonly providerCode?: AdminProviderDiagnosticCode;
  constructor(
    stage: AdminInstallationReconciliationError['stage'],
    detail: { providerCode?: AdminProviderDiagnosticCode } = {},
  ) {
    super('Current installation unavailable');
    this.name = 'AdminInstallationReconciliationError';
    this.stage = stage;
    if (detail.providerCode) this.providerCode = detail.providerCode;
  }
}
export class AdminAuthenticationBusyError extends Error {
  /** Structural marker: separately bundled server modules cannot rely on class identity. */
  readonly transient = true;
  readonly authentication = true;
  constructor() {
    super('Shopify is busy');
    this.name = 'AdminAuthenticationBusyError';
  }
}

const SHOP = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const SHOP_ID = /^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/;
const READ = ['read_products', 'write_products'];

/**
 * Long enough for one screen's requests to share one Shopify read; short enough that a scope
 * change in Shopify appears within half a minute.
 */
export const ADMIN_INSTALLATION_REUSE_MS = 30_000;
/**
 * `IDLE_POLL_MS` in the admin editor's selected-product-polling.ts is tuned to fall between this
 * and the reuse limit.
 */
export const ADMIN_INSTALLATION_REFRESH_AHEAD_MS = 20_000;
/** Bounds how long a staff permission change in Shopify takes to apply. */
export const ADMIN_GRANT_REUSE_MAX_MS = 5 * 60_000;

export interface AdminAuthenticationOptions {
  /** Staff-sensitive: exchange again and reuse no remembered grant or installation. */
  fresh?: boolean;
  /** Verify the exact existing installation without reconciling it. */
  recoverFrom?: AdminActor;
  /**
   * With `fresh`: the actor's authority runs until this time instead of the session token's end,
   * never past the online grant.
   */
  authorityUntilMs?: number;
}

export class AdminRecoveryAuthorityError extends Error {}

export function adminAuthorityExpiry(
  identityExpiresAtMs: number,
  grantExpiresAtMs: number,
  options: AdminAuthenticationOptions = {},
): number {
  return options.fresh && options.authorityUntilMs !== undefined
    ? Math.min(options.authorityUntilMs, grantExpiresAtMs - CREDENTIAL_MARGIN_MS)
    : Math.min(identityExpiresAtMs, grantExpiresAtMs);
}

type Pending<T> = { value?: T; promise: Promise<T> };
/**
 * Staging measured an exchange at about 0.4 s and a call at 0.1-0.35 s. Past either limit nobody
 * waits, and Shopify may refuse the call.
 */
export const ADMIN_TOKEN_TURN_MS = 2_000;
type TurnLimitStage = Extract<AdminAuthenticationStage, `${string}_WAIT_LIMIT_REACHED`>;
type InstallationObservation = {
  installation: AdminInstallation;
  observedAtMs: number;
  refreshId?: symbol;
  refreshedFrom?: symbol;
};
export function createAdminAuthenticationCache<G extends OnlineAdminGrant = OnlineAdminGrant>(
  options: { maxGrants?: number; maxInstallations?: number } = {},
) {
  const maxGrants = options.maxGrants ?? 1000;
  const maxInstallations = options.maxInstallations ?? 500;
  const grants = new Map<string, { grant: G; rememberedAtMs: number }>();
  const installations = new Map<string, InstallationObservation>();
  const pendingGrants = new Map<string, Pending<G>>();
  const pendingInstallations = new Map<string, Pending<AdminInstallation>>();
  const calls = new Map<string, Set<Promise<unknown>>>();
  const turns = new Map<string, Promise<void>>();
  function forgetShop(shop: string) {
    installations.delete(shop);
    for (const key of grants.keys()) if (key.startsWith(`${shop}\n`)) grants.delete(key);
  }
  function bounded<V>(map: Map<string, V>, key: string, value: V, limit: number) {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value as string);
  }
  return {
    grants,
    installations,
    pendingGrants,
    pendingInstallations,
    rememberGrant(key: string, grant: G, rememberedAtMs: number) {
      bounded(grants, key, { grant, rememberedAtMs }, maxGrants);
    },
    /**
     * A changed installation revokes the shop's reused grants. `previous` counts only when none is
     * cached: a late finisher must not revoke newer grants.
     */
    rememberInstallation(
      shop: string,
      installation: AdminInstallation,
      observedAtMs: number,
      previous?: AdminInstallation,
      refreshedFrom?: symbol,
    ) {
      previous = installations.get(shop)?.installation ?? previous;
      if (
        previous &&
        (previous.installationGeneration !== installation.installationGeneration ||
          previous.installationId !== installation.installationId ||
          previous.tenantShopId !== installation.tenantShopId ||
          previous.shopId !== installation.shopId)
      ) {
        forgetShop(shop);
        refreshedFrom = undefined;
      }
      bounded(installations, shop, { installation, observedAtMs, refreshedFrom }, maxInstallations);
    },
    /**
     * Shopify revokes the session's previous online token on issuance, so exchanges never overlap,
     * and they take turns with publish calls.
     */
    exchange(
      key: string,
      run: () => Promise<G>,
      matches: (grant: G) => boolean,
      now: () => number,
      limitReached: (stage: TurnLimitStage) => void = () => {},
    ): Promise<G> {
      const previous = pendingGrants.get(key);
      return start(pendingGrants, key, async () => {
        if (previous) await previous.promise.catch(() => {});
        let release = () => {};
        const turn = new Promise<void>((resolve) => {
          release = resolve;
        });
        turns.set(key, turn);
        const endTurn = () => {
          if (turns.get(key) === turn) turns.delete(key);
          release();
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = (stage: TurnLimitStage, reached: () => void) => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            reached();
            try {
              limitReached(stage);
            } catch {
              /* Logging never changes the exchange. */
            }
          }, ADMIN_TOKEN_TURN_MS);
        };
        try {
          const inFlight = calls.get(key);
          if (inFlight)
            await Promise.race([
              Promise.allSettled(inFlight),
              new Promise<void>((resolve) => limit('ONLINE_EXCHANGE_WAIT_LIMIT_REACHED', resolve)),
            ]);
          limit('PUBLISH_CALL_WAIT_LIMIT_REACHED', endTurn);
          const startedAt = now();
          const exchanged = await run();
          if (matches(exchanged)) bounded(grants, key, { grant: exchanged, rememberedAtMs: startedAt }, maxGrants);
          return exchanged;
        } finally {
          clearTimeout(timer);
          endTurn();
        }
      });
    },
    /**
     * No exchange replaces the token during `run`. `run` must take its token itself and must not
     * `call` or exchange for the same session, which would deadlock. Turns hold within one web
     * process only.
     */
    async call<T>(key: string, run: () => Promise<T>): Promise<T> {
      for (let turn = turns.get(key); turn; turn = turns.get(key)) await turn;
      const running = run();
      const inFlight = calls.get(key) ?? new Set();
      calls.set(key, inFlight.add(running));
      try {
        return await running;
      } finally {
        inFlight.delete(running);
        if (!inFlight.size && calls.get(key) === inFlight) calls.delete(key);
      }
    },
    forgetShop,
    size() {
      return { grants: grants.size, installations: installations.size };
    },
  };
}
export const adminGrantKey = (identity: { shop: string; staffId: string; sessionId: string }) =>
  `${identity.shop}\n${identity.staffId}\n${identity.sessionId}`;
export function sameGrantAuthority(a: OnlineAdminGrant, b: OnlineAdminGrant): boolean {
  const scopes = (values: string[]) => [...values].sort().join(',');
  return (
    a.shop === b.shop &&
    a.staffId === b.staffId &&
    a.accountOwner === b.accountOwner &&
    scopes(a.appScopes) === scopes(b.appScopes) &&
    scopes(a.userScopes) === scopes(b.userScopes)
  );
}
export type AdminAuthenticationCache<G extends OnlineAdminGrant = OnlineAdminGrant> = ReturnType<
  typeof createAdminAuthenticationCache<G>
>;
export type AdminAuthenticationDetail = {
  providerCode?: AdminProviderDiagnosticCode;
  durationMs?: number;
  failureStage?: AdminAuthenticationStage;
};
export type AdminAuthenticationDiagnostic = (
  stage: AdminAuthenticationStage,
  detail?: AdminAuthenticationDetail,
) => void;
const SECURITY_RELEVANT_REFRESH_FAILURES: readonly AdminAuthenticationStage[] = [
  'TENANT_NOT_FOUND_OR_SHOP_ID_MISMATCH',
  'INSTALLATION_BOOTSTRAP_IDENTITY_MISMATCH',
  'INSTALLATION_BOOTSTRAP_STALE_STATE',
  'INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED',
];
export function adminAuthenticationLogRecord(
  authStage: AdminAuthenticationStage,
  correlationId: string,
  detail: AdminAuthenticationDetail = {},
) {
  const warn =
    authStage === 'INSTALLATION_REFRESH_AHEAD_REJECTED' ||
    detail.providerCode !== undefined ||
    (detail.failureStage !== undefined && SECURITY_RELEVANT_REFRESH_FAILURES.includes(detail.failureStage));
  return {
    level: warn ? ('warn' as const) : ('info' as const),
    details: {
      authStage,
      correlationId,
      ...(detail.providerCode === undefined ? {} : { providerCode: detail.providerCode }),
      ...(detail.failureStage === undefined ? {} : { failureStage: detail.failureStage }),
      ...(detail.durationMs === undefined ? {} : { durationMs: detail.durationMs }),
    },
  };
}
export type AdminAuthentication<G extends OnlineAdminGrant> = {
  actor: AdminActor;
  grant: G;
  installation: AdminInstallation;
};

function start<T>(pending: Map<string, Pending<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const entry: Pending<T> = {
    promise: load().finally(() => {
      if (pending.get(key) === entry) pending.delete(key);
    }),
  };
  pending.set(key, entry);
  return entry.promise;
}
/** `joined` tells a caller that another request started the call. */
function share<T>(
  pending: Map<string, Pending<T>>,
  key: string,
  load: () => Promise<T>,
): { promise: Promise<T>; joined: boolean } {
  const existing = pending.get(key);
  if (existing) return { promise: existing.promise, joined: true };
  return { promise: start(pending, key, load), joined: false };
}
/**
 * Uninstall enrollment is idempotent and precedes the request's effect, so its 429/5xx can be
 * retried too.
 */
function transientFailure(error: unknown): boolean {
  return (
    (error instanceof AdminOnlineIdentityError && error.transient) ||
    (error instanceof AdminInstallationReconciliationError &&
      error.stage === 'UNINSTALL_ENROLLMENT_FAILED' &&
      (error.providerCode === 'HTTP_429' || error.providerCode === 'HTTP_5XX'))
  );
}

function installationRejection(installation: AdminInstallation, shop: string): AdminAuthenticationStage | undefined {
  if (installation.shop !== shop || !SHOP_ID.test(installation.shopId) || !Array.isArray(installation.grantedScopes))
    return 'INSTALLATION_PROVIDER_SHAPE_OR_IDENTITY_MISMATCH';
  if (!installation.active || !installation.tenantShopId || !/^[1-9][0-9]*$/.test(installation.installationGeneration))
    return 'CURRENT_INSTALLATION_MISSING_OR_INACTIVE';
  if (!installation.installationId || installation.installationId !== installation.trustedInstallationId)
    return 'CURRENT_INSTALLATION_ID_MISMATCH';
  return undefined;
}

/**
 * `fresh` bypasses reuse. Outages throw, so HTTP answers 503 (409 BUSY when throttled); invalid
 * identity is null (401).
 */
export function createAdminGrantAuthenticator<G extends OnlineAdminGrant>(
  port: AdminIdentityPort<G>,
  now: () => number = Date.now,
  diagnostic: AdminAuthenticationDiagnostic = () => {},
  cache?: AdminAuthenticationCache<G>,
) {
  function unavailable(error: unknown): never {
    if (transientFailure(error)) throw new AdminAuthenticationBusyError();
    throw new Error('Authentication unavailable');
  }
  /**
   * A failed read leaves the observation to expire and never exchanges a grant. Requests never
   * join this read.
   */
  function refreshAhead(
    cache: AdminAuthenticationCache<G>,
    observation: InstallationObservation,
    online: G,
    grantKey: string,
  ) {
    const shop = observation.installation.shop;
    // Already replaced or dropped: a read would only repeat the reconciliation.
    if (cache.installations.get(shop) !== observation) return;
    const refreshId = Symbol();
    observation.refreshId = refreshId;
    const startedAt = now();
    const durationMs = () => Math.max(0, now() - startedAt);
    // A port that throws synchronously must not fail the already authorized request.
    new Promise<AdminInstallation>((resolve) =>
      resolve(port.readInstallation(online, INSTALLATION_READ_BUDGET_MS, { background: true })),
    )
      .then(
        (refreshed) => {
          if (cache.installations.get(shop) !== observation) return;
          const rejection = installationRejection(refreshed, shop);
          if (rejection) {
            cache.forgetShop(shop);
            diagnostic('INSTALLATION_REFRESH_AHEAD_REJECTED', { failureStage: rejection, durationMs: durationMs() });
            return;
          }
          cache.rememberInstallation(shop, refreshed, startedAt, observation.installation, refreshId);
          diagnostic('INSTALLATION_REFRESH_AHEAD_SUCCEEDED', { durationMs: durationMs() });
        },
        async (error: unknown) => {
          // The observation stays: a token can be refused for reasons other than uninstall, which
          // the fence and reuse limit still catch.
          const known =
            error instanceof AdminOnlineIdentityError || error instanceof AdminInstallationReconciliationError;
          const failureStage = known ? error.stage : 'INSTALLATION_PROVIDER_READ_FAILED';
          const readMs = durationMs();
          // Shopify has been seen to refuse a session's older token once it issues the next
          // (undocumented), so that is expected. Refusal of the current token is a failure.
          if (known && error.providerCode === 'HTTP_401') {
            // The newer exchange that revoked the token may still be in flight; wait for it in the
            // background only.
            await cache.pendingGrants.get(grantKey)?.promise.catch(() => {});
            const newer = cache.grants.get(grantKey);
            // A newer token was stored at or after the refusal; it need not have caused it.
            if (newer && newer.grant !== online) {
              diagnostic('INSTALLATION_REFRESH_AHEAD_SUPERSEDED', { failureStage, durationMs: readMs });
              return;
            }
          }
          diagnostic('INSTALLATION_REFRESH_AHEAD_FAILED', {
            failureStage,
            ...(known && error.providerCode ? { providerCode: error.providerCode } : {}),
            durationMs: readMs,
          });
        },
      )
      .catch(() => {});
  }
  return async (
    request: Request,
    options: AdminAuthenticationOptions = {},
    rejectedOnlineGrant?: G,
  ): Promise<AdminAuthentication<G> | null> => {
    const authorization = request.headers.get('Authorization');
    const match = /^Bearer ([^\s]{1,8192})$/.exec(authorization ?? '');
    if (!match) {
      diagnostic(authorization === null ? 'BEARER_MISSING' : 'BEARER_MALFORMED');
      return null;
    }
    let identity: VerifiedAdminIdentity;
    try {
      identity = await port.verifySessionToken(match[1]!);
    } catch (error) {
      diagnostic(
        error instanceof AdminOnlineIdentityError &&
          (error.stage === 'SESSION_IDENTITY_REJECTED' || error.stage.startsWith('SESSION_TOKEN_'))
          ? error.stage
          : 'SESSION_TOKEN_REJECTED',
      );
      return null;
    }
    const current = now();
    if (
      !SHOP.test(identity.shop) ||
      !identity.staffId ||
      !identity.sessionId ||
      !Number.isFinite(identity.expiresAtMs) ||
      identity.expiresAtMs <= current
    ) {
      diagnostic('SESSION_IDENTITY_REJECTED');
      return null;
    }
    const recovery = options.recoverFrom;
    if (
      recovery &&
      (!rejectedOnlineGrant ||
        identity.shop !== recovery.shop ||
        identity.staffId !== recovery.staffId ||
        identity.sessionId !== recovery.sessionId)
    )
      throw new AdminRecoveryAuthorityError();
    const reuse = !!cache && !!port.confirmInstallation && !options.fresh;
    let installation: AdminInstallation | undefined;
    let reusedObservation: InstallationObservation | undefined;
    let confirmedRefresh: symbol | undefined;
    // Fresh requests read for themselves, but a changed installation still revokes reused grants.
    const previousObservation = cache && !recovery ? cache.installations.get(identity.shop) : undefined;
    if (reuse && !recovery) {
      const cached = previousObservation;
      if (cached && current - cached.observedAtMs < ADMIN_INSTALLATION_REUSE_MS && current >= cached.observedAtMs) {
        const refreshId = cached.refreshId;
        const confirmed = await port.confirmInstallation!(cached.installation).catch(() => false);
        const latest = cache.installations.get(identity.shop);
        if (latest === cached) {
          if (confirmed) reusedObservation = cached;
          else cache.forgetShop(identity.shop);
        } else if (confirmed) confirmedRefresh = refreshId;
        installation = reusedObservation?.installation;
      } else if (cached) cache.installations.delete(identity.shop);
    }
    const grantKey = adminGrantKey(identity);
    const reusable = (cached: { grant: G; rememberedAtMs: number }, at: number) =>
      cached.grant.expiresAtMs - CREDENTIAL_MARGIN_MS > at &&
      at >= cached.rememberedAtMs &&
      at - cached.rememberedAtMs < ADMIN_GRANT_REUSE_MAX_MS;
    let grant: G | undefined;
    if (reuse) {
      const cached = cache.grants.get(grantKey);
      // A stale entry stays until replaced, so a newer exchange is published to it at once; only
      // forgetShop deletes grants.
      if (
        cached &&
        reusable(cached, current) &&
        (!recovery || (cached.grant !== rejectedOnlineGrant && !cache.pendingGrants.has(grantKey)))
      )
        grant = cached.grant;
    }
    const reusedGrant = grant !== undefined;
    async function exchangeGrant(): Promise<G> {
      try {
        // Only the exchange publishes its grant: installation checks finish out of order and must
        // not republish a superseded one.
        const exchange = async () => {
          if (now() >= identity.expiresAtMs) throw new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED');
          return port.exchangeOnlineGrant(match![1]!, identity);
        };
        if (!cache) return await exchange();
        const previous = cache.pendingGrants.get(grantKey);
        if (reuse && previous) return await previous.promise;
        return await cache.exchange(grantKey, exchange, grantMatches, now, diagnostic);
      } catch (error) {
        diagnostic(
          error instanceof AdminOnlineIdentityError ? error.stage : 'ONLINE_EXCHANGE_FAILED',
          error instanceof AdminOnlineIdentityError && error.providerCode
            ? { providerCode: error.providerCode }
            : undefined,
        );
        if (error instanceof AdminOnlineIdentityError && !error.transient) throw error;
        return unavailable(error);
      }
    }
    const grantMatches = (candidate: G) =>
      candidate.shop === identity.shop &&
      candidate.staffId === identity.staffId &&
      Number.isFinite(candidate.expiresAtMs) &&
      candidate.expiresAtMs > current &&
      Array.isArray(candidate.appScopes) &&
      Array.isArray(candidate.userScopes);
    if (!grant) grant = await exchangeGrant();
    if (!grantMatches(grant)) {
      diagnostic('ONLINE_GRANT_MISMATCH');
      if (recovery) throw new AdminRecoveryAuthorityError();
      return null;
    }
    diagnostic(reusedGrant ? 'ONLINE_GRANT_REUSED_SUCCEEDED' : 'ONLINE_EXCHANGE_SUCCEEDED');
    // An exchange adds a wait during which the installation can change, so read inline despite a
    // cached refresh.
    if (reusedGrant && confirmedRefresh !== undefined) {
      const refreshed = cache?.installations.get(identity.shop);
      if (refreshed?.refreshedFrom === confirmedRefresh) {
        const age = now() - refreshed.observedAtMs;
        if (age >= 0 && age < ADMIN_INSTALLATION_REUSE_MS) {
          reusedObservation = refreshed;
          installation = refreshed.installation;
        }
      }
    }
    const reusedInstallation = installation !== undefined;
    if (!installation) {
      // At most three reads: the first, a waiter's retry with its own grant, and replacements for a
      // grant Shopify rejected. All share one budget.
      const readsStartedAt = now();
      const remainingBudget = () => INSTALLATION_READ_BUDGET_MS - (now() - readsStartedAt);
      let exchanged = !reusedGrant;
      for (let attempt = 1; !installation && attempt <= 3; attempt++) {
        let joined = false;
        try {
          const budgetMs = remainingBudget();
          const read = () => port.readInstallation(grant!, budgetMs);
          if (reuse && !recovery && attempt === 1) {
            const pending = share(cache.pendingInstallations, identity.shop, read);
            joined = pending.joined;
            installation = await pending.promise;
          } else installation = await read();
        } catch (error) {
          const known =
            error instanceof AdminOnlineIdentityError || error instanceof AdminInstallationReconciliationError;
          diagnostic(
            known ? error.stage : 'INSTALLATION_PROVIDER_READ_FAILED',
            known && error.providerCode ? { providerCode: error.providerCode } : undefined,
          );
          const transient = transientFailure(error);
          // Every new exchange revokes the session's previous token. So a rejected grant takes a
          // newer one another request exchanged; exchanging again would revoke that one in turn.
          const rejectedGrant =
            !joined &&
            !transient &&
            (error instanceof AdminOnlineIdentityError ||
              (error instanceof AdminInstallationReconciliationError && error.providerCode === 'HTTP_401'));
          // No read would use a replacement after the last one, and an exchange would revoke the
          // other requests' token.
          if (
            transient ||
            attempt === 3 ||
            !(rejectedGrant || joined) ||
            remainingBudget() < MIN_INSTALLATION_ATTEMPT_MS
          )
            unavailable(error);
          if (rejectedGrant) {
            const newer = cache?.grants.get(grantKey);
            const inFlight = cache?.pendingGrants.get(grantKey);
            if (newer && newer.grant !== grant && reusable(newer, now()) && grantMatches(newer.grant)) {
              grant = newer.grant;
              diagnostic('ONLINE_GRANT_REUSED_SUCCEEDED');
            } else if (inFlight || !exchanged) {
              // A joined exchange that fails leaves this request its own.
              let replaced = inFlight
                ? await inFlight.promise.catch((joinedError) => (exchanged ? unavailable(joinedError) : undefined))
                : undefined;
              const own = !replaced;
              if (!replaced) {
                replaced = await exchangeGrant();
                exchanged = true;
              }
              if (replaced === grant) unavailable(error);
              grant = replaced;
              if (!grantMatches(grant)) {
                diagnostic('ONLINE_GRANT_MISMATCH');
                if (recovery) throw new AdminRecoveryAuthorityError();
                return null;
              }
              diagnostic(own ? 'ONLINE_EXCHANGE_SUCCEEDED' : 'ONLINE_GRANT_REUSED_SUCCEEDED');
            } else unavailable(error);
          }
        }
      }
      if (!installation) unavailable(new Error('Installation read returned no result'));
    } else diagnostic('INSTALLATION_OBSERVATION_REUSED_SUCCEEDED');
    const rejection = installationRejection(installation, identity.shop);
    if (rejection) {
      diagnostic(rejection);
      if (recovery) throw new AdminRecoveryAuthorityError();
      return null;
    }
    if (
      recovery &&
      (installation.shopId !== recovery.shopId ||
        installation.tenantShopId !== recovery.tenantShopId ||
        installation.installationId !== recovery.installationId ||
        installation.installationGeneration !== recovery.installationGeneration)
    )
      throw new AdminRecoveryAuthorityError();
    diagnostic('TENANT_RECONCILIATION_SUCCEEDED');
    if (cache && !recovery && !reusedInstallation)
      cache.rememberInstallation(identity.shop, installation, current, previousObservation?.installation);
    if (
      reusedObservation &&
      !reusedObservation.refreshId &&
      current - reusedObservation.observedAtMs >= ADMIN_INSTALLATION_REFRESH_AHEAD_MS
    )
      refreshAhead(cache!, reusedObservation, grant, grantKey);
    const canRead = [grant.appScopes, grant.userScopes, installation.grantedScopes].every((scopes) =>
      READ.some((scope) => scopes.includes(scope)),
    );
    const canEdit = [grant.appScopes, grant.userScopes, installation.grantedScopes].every((scopes) =>
      scopes.includes('write_products'),
    );
    const canReadOrders = [grant.appScopes, grant.userScopes, installation.grantedScopes].every((scopes) =>
      scopes.includes('read_orders'),
    );
    diagnostic('AUTHENTICATION_SUCCEEDED');
    return {
      grant,
      installation,
      actor: {
        shop: identity.shop,
        shopId: installation.shopId,
        installationId: installation.installationId,
        tenantShopId: installation.tenantShopId,
        installationGeneration: installation.installationGeneration,
        staffId: identity.staffId,
        sessionId: identity.sessionId,
        expiresAtMs: adminAuthorityExpiry(identity.expiresAtMs, grant.expiresAtMs, options),
        sessionTokenExpiresAtMs: identity.expiresAtMs,
        canRead,
        canEdit,
        isAccountOwner: grant.accountOwner === true,
        canReadOrders,
        canReadArtwork: canReadOrders,
        canUploadArtwork: canReadOrders && canEdit,
      },
    };
  };
}

export function createAdminAuthenticator<G extends OnlineAdminGrant>(
  port: AdminIdentityPort<G>,
  now: () => number = Date.now,
  diagnostic: AdminAuthenticationDiagnostic = () => {},
  cache?: AdminAuthenticationCache<G>,
) {
  const authenticate = createAdminGrantAuthenticator(port, now, diagnostic, cache);
  return async (request: Request, options: AdminAuthenticationOptions = {}): Promise<AdminActor | null> =>
    (await authenticate(request, options))?.actor ?? null;
}
