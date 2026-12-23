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
  /** True only from the verified online associated_user response. */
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
  /** Shop timezone from the same provider observation. */
  ianaTimezone?: string;
}
export interface AdminIdentityPort<G extends OnlineAdminGrant = OnlineAdminGrant> {
  /** Shopify SDK adapter verifies JWT signature, audience, issuer and expiry. */
  verifySessionToken(token: string): Promise<VerifiedAdminIdentity>;
  /** Online exchange must bind the grant's staff and shop to that identity. */
  exchangeOnlineGrant(token: string, identity: VerifiedAdminIdentity): Promise<G>;
  /** Read current provider and durable installation state. Provider reads stay within
   * `budgetMs`, the remaining installation read budget of the request. `background`: a #913
   * refresh-ahead read, which reports its outcome itself and emits no inline success stages. */
  readInstallation(grant: G, budgetMs?: number, options?: { background?: boolean }): Promise<AdminInstallation>;
  /** Durable fence for a reused observation: true only while the shop's current
   * database installation (active, generation, external installation id, tenant)
   * still equals it. Without this port nothing is reused. */
  confirmInstallation?(installation: AdminInstallation): Promise<boolean>;
}

/** Durable reconciliation exposes only its fixed failing stage (and, for a Shopify call, its
 * bounded provider code), never database or provider messages. */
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
/** Shopify was throttling or degraded during authentication; the request can be retried. */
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

/** A verified installation observation is reused for at most this long, and every
 * reuse is fenced against the durable installation. Long enough for one screen's
 * burst of requests (and its follow-ups) to share one Shopify read; short enough
 * that a scope change granted in Shopify appears within half a minute. */
export const ADMIN_INSTALLATION_REUSE_MS = 30_000;
/** Owner decision (13 Dec 2026, #913): a request that reuses an observation at least this old
 * still answers from it and starts one background re-read, so an active admin session rarely
 * pays the re-read inline. Every reuse remains bounded by ADMIN_INSTALLATION_REUSE_MS.
 * The admin editor's IDLE_POLL_MS (frontend/admin/src/islands/selected-product-polling.ts) is tuned to
 * fall between this and the reuse limit; test/admin/editor-idle-poll-auth.test.mts pins that (#964). */
export const ADMIN_INSTALLATION_REFRESH_AHEAD_MS = 20_000;
/** Owner decision (14 Nov 2026): a remembered online grant is reused for at most five
 * minutes, so staff permission changes in Shopify apply within that time even on
 * non-sensitive actions. */
export const ADMIN_GRANT_REUSE_MAX_MS = 5 * 60_000;

/** Options of one authentication. */
export interface AdminAuthenticationOptions {
  /** Staff-sensitive: exchange again and reuse no remembered grant or installation. */
  fresh?: boolean;
  /** Editor read recovery. Verify the exact existing installation without reconciling it. */
  recoverFrom?: AdminActor;
  /** Owner decision (25 Nov 2026), publish only: with `fresh`, the actor's authority
   * (`expiresAtMs`) runs until this time instead of ending with the App Bridge session token.
   * The token must still be valid when the request authenticates, and the authority never
   * outlasts the online staff grant (less CREDENTIAL_MARGIN_MS) its writes use. */
  authorityUntilMs?: number;
}

/** The session is valid, but the editor read can no longer use its original authority. */
export class AdminRecoveryAuthorityError extends Error {}

/** The actor's authority deadline. By default it ends with the session token or the online grant,
 * whichever comes first; a fresh publish request may instead run to `authorityUntilMs` (its accepted
 * time plus 60 s), still bounded by the online grant its Shopify writes use. */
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
/** The longest an online exchange waits for the publish calls of its staff session, and the longest those calls
 * then wait for its answer. Staging measured an exchange at about 0.4 s and a call at 0.1-0.35 s; the longest turn
 * of a call (a hold's reads and write) is 3 calls, 5 with a re-hold. Together they add at most 4 s per exchange.
 * One activation step can meet two exchanges, at its pre-hold snapshot and at `acquire`. If both are slow, the waits
 * can outlast a release record that had little more than its least 7 s left (PUBLICATION_STEP_RELEASE_LEAD_MS). The
 * status write is then refused after ACQUISITION_PENDING was committed: the product stays ACTIVE, and Retry answers
 * OPERATOR_HOLD. Past either limit nobody waits, and Shopify may refuse the call as it did before turns. */
export const ADMIN_TOKEN_TURN_MS = 2_000;
type TurnLimitStage = Extract<AdminAuthenticationStage, `${string}_WAIT_LIMIT_REACHED`>;
/** A verified observation and the identity of its one background refresh (#913). A result carries
 * `refreshedFrom` only if the refresh verified the same installation. */
type InstallationObservation = {
  installation: AdminInstallation;
  observedAtMs: number;
  refreshId?: symbol;
  refreshedFrom?: symbol;
};
/** Process-local reuse of verified authentication facts. Bounded; oldest entries are evicted first. */
export function createAdminAuthenticationCache<G extends OnlineAdminGrant = OnlineAdminGrant>(
  options: { maxGrants?: number; maxInstallations?: number } = {},
) {
  const maxGrants = options.maxGrants ?? 1000;
  const maxInstallations = options.maxInstallations ?? 500;
  const grants = new Map<string, { grant: G; rememberedAtMs: number }>();
  const installations = new Map<string, InstallationObservation>();
  const pendingGrants = new Map<string, Pending<G>>();
  const pendingInstallations = new Map<string, Pending<AdminInstallation>>();
  /** Per staff session: the publish calls in flight, and the exchange that has the turn. */
  const calls = new Map<string, Set<Promise<unknown>>>();
  const turns = new Map<string, Promise<void>>();
  /** A changed installation revokes every reused grant for the shop as well. */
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
    /** An observation of another installation (generation, external id, tenant or Shopify shop) than
     * the shop's current one revokes the shop's reused grants first. `previous`, the observation when
     * the read began, is compared only when none is cached now: a request that finishes after another
     * has already recorded the change must not revoke grants exchanged since. */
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
    /** One online exchange for `key`, started after any exchange already issuing for it: Shopify
     * revokes the session's previous online token on issuance (#480), so exchanges never overlap.
     * A matching result is published at once, so other requests take it instead of exchanging.
     * It takes turns with the session's publish calls (`call`): it first lets those in flight finish.
     * `limitReached` logs a wait that ended at ADMIN_TOKEN_TURN_MS instead. */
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
    /** One Shopify call of a publish with the session's online token, or a few that need the same one. No exchange
     * of the session replaces that token meanwhile: a refused or half-seen status or field write stops a publish
     * for good. A call waits for the exchange that has the turn, and goes before the next one queued. `run` takes its
     * token itself, and starts its own deadlines and last checks, after the wait. It must not make another `call`
     * or exchange for the same session, which would wait for this one.
     * The shop currency read takes a turn wherever it is used, so also when the editor opens.
     * Turns hold within one web process, and each environment runs one. While a deploy overlaps two, an exchange in
     * the other process can still revoke the token during a call, as before turns. */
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
/** The cache key of one staff member's online session in one shop. */
export const adminGrantKey = (identity: { shop: string; staffId: string; sessionId: string }) =>
  `${identity.shop}\n${identity.staffId}\n${identity.sessionId}`;
/** Same staff, shop and permissions: a newer token of one session that changes no authority. */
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
/** `durationMs`: a background installation refresh's duration; `failureStage`: why it failed or was rejected. */
export type AdminAuthenticationDetail = {
  providerCode?: AdminProviderDiagnosticCode;
  durationMs?: number;
  failureStage?: AdminAuthenticationStage;
};
export type AdminAuthenticationDiagnostic = (
  stage: AdminAuthenticationStage,
  detail?: AdminAuthenticationDetail,
) => void;
/** Background refresh failures that point at a changed or mismatched installation rather than an outage. */
const SECURITY_RELEVANT_REFRESH_FAILURES: readonly AdminAuthenticationStage[] = [
  'TENANT_NOT_FOUND_OR_SHOP_ID_MISMATCH',
  'INSTALLATION_BOOTSTRAP_IDENTITY_MISMATCH',
  'INSTALLATION_BOOTSTRAP_STALE_STATE',
  'INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED',
];
/** The `admin_authentication` log record of one diagnostic: warn for a provider code, a rejected
 * refresh or a security-relevant refresh failure, info otherwise. Only bounded fields are passed on. */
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

/** Starts a provider call and publishes it under `key` for later callers to join. */
function start<T>(pending: Map<string, Pending<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const entry: Pending<T> = {
    promise: load().finally(() => {
      if (pending.get(key) === entry) pending.delete(key);
    }),
  };
  pending.set(key, entry);
  return entry.promise;
}
/** Single flight per key: concurrent callers share one provider call; failures are not kept.
 * `joined` tells a caller that the call was started by another request. */
function share<T>(
  pending: Map<string, Pending<T>>,
  key: string,
  load: () => Promise<T>,
): { promise: Promise<T>; joined: boolean } {
  const existing = pending.get(key);
  if (existing) return { promise: existing.promise, joined: true };
  return { promise: start(pending, key, load), joined: false };
}
/** Shopify was throttling or degraded; the same request can succeed later. Uninstall
 * enrollment is idempotent and precedes the request's effect, so its 429/5xx is too. */
function transientFailure(error: unknown): boolean {
  return (
    (error instanceof AdminOnlineIdentityError && error.transient) ||
    (error instanceof AdminInstallationReconciliationError &&
      error.stage === 'UNINSTALL_ENROLLMENT_FAILED' &&
      (error.providerCode === 'HTTP_429' || error.providerCode === 'HTTP_5XX'))
  );
}

/** The rejection stage of an installation observation that cannot authorize `shop`, if any. */
function installationRejection(installation: AdminInstallation, shop: string): AdminAuthenticationStage | undefined {
  if (installation.shop !== shop || !SHOP_ID.test(installation.shopId) || !Array.isArray(installation.grantedScopes))
    return 'INSTALLATION_PROVIDER_SHAPE_OR_IDENTITY_MISMATCH';
  if (!installation.active || !installation.tenantShopId || !/^[1-9][0-9]*$/.test(installation.installationGeneration))
    return 'CURRENT_INSTALLATION_MISSING_OR_INACTIVE';
  if (!installation.installationId || installation.installationId !== installation.trustedInstallationId)
    return 'CURRENT_INSTALLATION_ID_MISMATCH';
  return undefined;
}

/** Every request verifies its session token (signature, audience, expiry, not-before).
 * With a cache, a verified online grant is reused for the same shop, staff and
 * session until shortly before its expiry, and an installation observation for
 * ADMIN_INSTALLATION_REUSE_MS, fenced against the durable installation on every
 * reuse; one reused for ADMIN_INSTALLATION_REFRESH_AHEAD_MS or more is re-read in the
 * background (#913). `fresh` (staff-sensitive actions) bypasses both. Provider or database
 * outages throw so HTTP responds 503 (409 BUSY when Shopify is throttling);
 * invalid identity is null and responds 401. */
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
  /** #913 refresh-ahead: one background re-read per reused observation, after the request that
   * triggers it has been authorized from that still-valid observation. It changes the cache only
   * while the observation it refreshes is still the shop's entry: a valid result replaces it,
   * observed when the read started; an invalid one forgets the shop at once. A failed read leaves
   * the observation to expire on its own; the read never exchanges a grant (#480). A 401 on a
   * token that a newer exchange has since replaced under `grantKey`, or replaces once the exchange
   * still in flight for it settles (#993), is reported as superseded, not as a failure. Requests
   * never join it: once the observation expires a request reads for itself, as without the refresh. */
  function refreshAhead(
    cache: AdminAuthenticationCache<G>,
    observation: InstallationObservation,
    online: G,
    grantKey: string,
  ) {
    const shop = observation.installation.shop;
    // Already replaced or dropped: a read would only repeat the reconciliation for nothing.
    if (cache.installations.get(shop) !== observation) return;
    const refreshId = Symbol();
    observation.refreshId = refreshId;
    const startedAt = now();
    const durationMs = () => Math.max(0, now() - startedAt);
    // A port that throws synchronously must not fail the request that was already authorized.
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
          // The observation stays until its limit: an online token can be refused for reasons other
          // than an uninstall, which the durable fence and the 30 s bound still catch.
          const known =
            error instanceof AdminOnlineIdentityError || error instanceof AdminInstallationReconciliationError;
          const failureStage = known ? error.stage : 'INSTALLATION_PROVIDER_READ_FAILED';
          const readMs = durationMs();
          // Shopify has been seen to refuse a session's older online token once it issues the next one
          // (#480; not documented), so a refusal of a replaced token is expected: the next read uses the
          // newer one. A refusal of the current token stays a failure (logout, uninstall, #790).
          if (known && error.providerCode === 'HTTP_401') {
            // Shopify has been seen to revoke the token when it issues the next one, before that exchange
            // has answered, so a newer exchange may still be in flight (#993). Exchanges of a session run one at a
            // time, so the pending one is the last; this waits for it in the background only.
            await cache.pendingGrants.get(grantKey)?.promise.catch(() => {});
            const newer = cache.grants.get(grantKey);
            // SUPERSEDED means a newer token for this session was stored at or after the refusal, not that it caused it.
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
      // An entry past its reuse limits stays until replaced, so a newer exchange
      // is published to it at once (#480); forgetShop alone deletes grants.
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
        // Only the exchange publishes its verified grant. Installation checks can finish
        // out of order and must never republish a superseded grant.
        const exchange = async () => {
          if (now() >= identity.expiresAtMs) throw new AdminOnlineIdentityError('ONLINE_EXCHANGE_REFRESH_REQUIRED');
          return port.exchangeOnlineGrant(match![1]!, identity);
        };
        if (!cache) return await exchange();
        const previous = cache.pendingGrants.get(grantKey);
        if (reuse && previous) return await previous.promise;
        // Fresh actions still get their own exchange, after any older exchange has finished issuing.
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
    // Starting or joining an exchange adds a wait during which the installation can change.
    // Keep the inline read in that case, even if the earlier refresh is still cached.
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
      // At most three reads: the first, one retry with its own grant for a waiter that joined
      // another request's failed read, and replacements for a grant Shopify rejected. Every read
      // gets the remaining budget; no retry starts without a minimum attempt left.
      const readsStartedAt = now();
      const remainingBudget = () => INSTALLATION_READ_BUDGET_MS - (now() - readsStartedAt);
      // At most one exchange per request: a fresh request has had it already.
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
          // A grant may have been revoked in Shopify: every newer online exchange for the same
          // staff session revokes the previous token (#480), as do uninstall, reinstall and logout.
          // A rejected grant is replaced by the newer grant another request already exchanged for
          // this session (or joins that exchange while it is in flight); only without one does the
          // request exchange, once. Exchanging again while a newer grant exists would revoke that
          // request's token in turn. Several concurrent exchanges (a publish, order artwork, an
          // editor recovery) can each overtake a read, so a newer grant is adopted on every
          // attempt. A waiter that joined another request's failed read (possibly another staff
          // member's grant) first retries once with its own grant.
          const rejectedGrant =
            !joined &&
            !transient &&
            (error instanceof AdminOnlineIdentityError ||
              (error instanceof AdminInstallationReconciliationError && error.providerCode === 'HTTP_401'));
          // The last read gets no replacement: no read would use it, and an exchange would only
          // revoke the token of every other request of this staff session.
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
              // A joined exchange that fails leaves this request its own, if it has not had one.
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
        canReadArtwork: grant.accountOwner === true && canRead,
        canUploadArtwork: grant.accountOwner === true && canEdit,
        canReadOrders:
          grant.accountOwner === true &&
          [grant.appScopes, grant.userScopes, installation.grantedScopes].every((scopes) =>
            scopes.includes('read_orders'),
          ),
      },
    };
  };
}

/** Actor-only form of createAdminGrantAuthenticator. */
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
