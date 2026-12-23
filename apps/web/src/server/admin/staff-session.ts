import { bootstrapExpiringOfflineCredentials, CREDENTIAL_MARGIN_MS } from '@insignia/application';
import { type DurableCore, ManagedInstallationError, type ManagedInstallationIdentity } from '@insignia/database';
import type { Observability } from '@insignia/observability';
import {
  canonicalAdminAccessScopes,
  type createAdminOnlineIdentity,
  INSTALLATION_READ_BUDGET_MS,
  type OnlineStaffGrant,
  type UninstallSubscriptionError,
} from '@insignia/shopify';
import type { createAutomaticUninstallEnrollment } from '@insignia/worker';
import {
  type AdminAuthenticationDiagnostic,
  type AdminInstallation,
  AdminInstallationReconciliationError,
  AdminRecoveryAuthorityError,
  adminAuthenticationLogRecord,
  adminGrantKey,
  createAdminAuthenticationCache,
  createAdminGrantAuthenticator,
  onlineGrantRejected,
  sameGrantAuthority,
} from './auth.js';
import type { AdminActor, AdminServices } from './contracts.js';
import { adminRouteOf, requestCorrelationId } from './request-context.ts';

type OnlineIdentity = ReturnType<typeof createAdminOnlineIdentity>;
/** What one authenticated request may use again later; it is held in this process only, with its actor. */
type StaffSession = {
  online: OnlineStaffGrant;
  token: string;
  /** The URL and headers the actor authenticated with, so a later step can confirm the same staff member with a
   * fresh online exchange (a new store's first Function creation from a draft write, spec §6.2). */
  request: Request;
  /** The stored request copy above would be given another one. */
  correlationId: string;
  timeZone: string | null;
};

/**
 * Signs staff in and answers, for each authenticated actor, what they may still use: the active installation,
 * their current online grant and their own session. One per web instance: verified grants and fenced
 * installation observations are reused per process.
 */
export function createStaffSessions({
  core,
  shopify,
  enrollUninstall,
  offlineBootstrap,
  logger,
}: {
  core: DurableCore;
  shopify: OnlineIdentity;
  enrollUninstall: ReturnType<typeof createAutomaticUninstallEnrollment>;
  /** Acquire the store's offline credential on the first authenticated request that can read. */
  offlineBootstrap: boolean;
  logger: Observability['logger'];
}) {
  const authenticationCache = createAdminAuthenticationCache<OnlineStaffGrant>();
  const sessions = new WeakMap<AdminActor, StaffSession>();
  async function active(actor: AdminActor): Promise<void> {
    const scope = await core.tenants.getActiveAuthorizationScope({
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    });
    if (!scope || scope.shopDomain !== actor.shop || 'gid://shopify/Shop/' + scope.shopifyShopId !== actor.shopId)
      throw new Error('Admin installation changed');
  }
  /** The online grant an authenticated request uses for Shopify. Every newer online exchange
   * for the same staff session revokes the previous token (#480), so when another request
   * has exchanged since, its newer grant replaces this request's one: same shop, staff,
   * session and permissions, newer token. A grant with different authority is never adopted. */
  function grant(actor: AdminActor): OnlineStaffGrant {
    const session = sessions.get(actor);
    let online = session?.online;
    const latest = authenticationCache.grants.get(adminGrantKey(actor))?.grant;
    if (session && online && latest && latest !== online && sameGrantAuthority(latest, online)) {
      online = latest;
      session.online = latest;
    }
    if (
      !online ||
      online.expiresAtMs <= Date.now() + CREDENTIAL_MARGIN_MS ||
      online.shop !== actor.shop ||
      !actor.canRead
    )
      throw new Error('Online staff grant unavailable');
    return online;
  }
  /** Runs a Shopify read, and once more when Shopify refused the request's online token because another
   * request of the same staff session exchanged a newer one meanwhile. Shopify can refuse the old token before
   * it has answered that exchange (#993), so this waits for one in flight; it never exchanges itself, which
   * would revoke that request's token in turn. `read` must take its token from `grant` on each run.
   * Reads only: a refused write is never sent again here. */
  async function repeatRefusedRead<T>(actor: AdminActor, read: () => Promise<T>): Promise<T> {
    const usable = () => {
      try {
        return grant(actor);
      } catch {
        return null;
      }
    };
    const before = usable();
    try {
      return await read();
    } catch (error) {
      if (!onlineGrantRejected(error)) throw error;
      await authenticationCache.pendingGrants.get(adminGrantKey(actor))?.promise.catch(() => {});
      const newer = usable();
      if (!newer || newer === before) throw error;
    }
    return read();
  }
  /** The installation a recovery names is still the active one. */
  async function assertRecoverable(recovery: AdminActor) {
    const current = await core.tenants.getManagedInstallationState(recovery.shop);
    if (
      !current?.active ||
      current.shopId !== recovery.tenantShopId ||
      current.currentGeneration !== recovery.installationGeneration ||
      current.externalInstallationId !== recovery.installationId ||
      `gid://shopify/Shop/${current.shopifyShopId}` !== recovery.shopId
    )
      throw new AdminRecoveryAuthorityError();
  }
  /** Recovery is evidence about the existing installation only. It cannot bootstrap,
   * reenroll webhooks or reconcile a provider installation the original read did not use. */
  async function readRecoveredInstallation(
    online: OnlineStaffGrant,
    readDeadline: number,
    diagnostic: AdminAuthenticationDiagnostic,
  ): Promise<AdminInstallation> {
    const provider = await shopify.readInstallation(online, readDeadline - Date.now());
    diagnostic('INSTALLATION_PROVIDER_READ_SUCCEEDED');
    const current = await core.tenants.getManagedInstallationState(online.shop);
    return {
      shop: provider.shop,
      shopId: provider.shopId,
      installationId: provider.installationId,
      trustedInstallationId: current?.externalInstallationId ?? '',
      tenantShopId: current?.shopId ?? '',
      installationGeneration: current?.currentGeneration ?? '',
      active: current?.active === true && `gid://shopify/Shop/${current.shopifyShopId}` === provider.shopId,
      grantedScopes: provider.grantedScopes,
      ianaTimezone: provider.ianaTimezone,
    };
  }
  /** Reads the store's installation from Shopify, records it as the current one and enrolls its uninstall webhook. */
  async function reconcileInstallation(
    online: OnlineStaffGrant,
    readDeadline: number,
    succeeded: AdminAuthenticationDiagnostic,
  ): Promise<AdminInstallation> {
    // Capture durable state before provider IO. A stale observation may
    // not reverse a generation committed while that IO was in flight.
    const expected = await core.tenants.getManagedInstallationState(online.shop).catch(() => {
      throw new AdminInstallationReconciliationError('TENANT_READ_FAILED');
    });
    const observationStartedAt = new Date();
    const provider = await shopify.readInstallation(online, readDeadline - Date.now());
    succeeded('INSTALLATION_PROVIDER_READ_SUCCEEDED');
    const identity: ManagedInstallationIdentity = {
      shopDomain: provider.shop,
      shopifyShopId: provider.shopId.slice('gid://shopify/Shop/'.length),
      externalInstallationId: provider.installationId,
    };
    let confirmation: ManagedInstallationIdentity | undefined;
    if (expected && expected.externalInstallationId !== provider.installationId) {
      const confirmed = await shopify.readInstallation(online, readDeadline - Date.now());
      if (
        confirmed.ianaTimezone !== provider.ianaTimezone ||
        [...confirmed.grantedScopes].sort().join(',') !== [...provider.grantedScopes].sort().join(',')
      )
        throw new AdminInstallationReconciliationError('INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED');
      confirmation = {
        shopDomain: confirmed.shop,
        shopifyShopId: confirmed.shopId.slice('gid://shopify/Shop/'.length),
        externalInstallationId: confirmed.installationId,
      };
    }
    const installed = await core.transactions
      .run((tx) =>
        core.tenants.ensureManagedInstallation(tx, {
          ...identity,
          expected,
          confirmation,
          observationStartedAt,
        }),
      )
      .catch((error: unknown) => {
        const stages = {
          identity_mismatch: 'INSTALLATION_BOOTSTRAP_IDENTITY_MISMATCH',
          state_changed: 'INSTALLATION_BOOTSTRAP_STALE_STATE',
          confirmation_required: 'INSTALLATION_BOOTSTRAP_CONFIRMATION_REQUIRED',
        } as const;
        throw new AdminInstallationReconciliationError(
          error instanceof ManagedInstallationError ? stages[error.kind] : 'INSTALLATION_BOOTSTRAP_WRITE_FAILED',
        );
      });
    const outcomes = {
      CREATED: 'INSTALLATION_BOOTSTRAP_CREATED_SUCCEEDED',
      REUSED: 'INSTALLATION_BOOTSTRAP_REUSED_SUCCEEDED',
      REINSTALLED: 'INSTALLATION_BOOTSTRAP_REINSTALLED_SUCCEEDED',
    } as const;
    succeeded(outcomes[installed.outcome]);
    await enrollUninstall(online, {
      shopId: installed.state.shopId,
      installationGeneration: installed.state.currentGeneration,
      externalInstallationId: provider.installationId,
      providerShopId: provider.shopId,
    }).catch((error: unknown) => {
      // Logged under its own stage; a refused online token keeps its provider code
      // so a revoked reused grant is replaced (#480).
      const providerCode =
        error instanceof Error && error.name === 'UninstallSubscriptionError'
          ? (error as UninstallSubscriptionError).providerCode
          : undefined;
      throw new AdminInstallationReconciliationError(
        'UNINSTALL_ENROLLMENT_FAILED',
        providerCode ? { providerCode } : {},
      );
    });
    return {
      shop: provider.shop,
      shopId: provider.shopId,
      installationId: provider.installationId,
      trustedInstallationId: installed.state.externalInstallationId ?? '',
      tenantShopId: installed.state.shopId,
      installationGeneration: installed.state.currentGeneration,
      active: installed.state.active,
      grantedScopes: provider.grantedScopes,
      ianaTimezone: provider.ianaTimezone,
    };
  }
  /** Any verified staff member who can read the app may bootstrap (#800): the expiring offline token
   * carries the app's granted scopes, not this staff member's permissions. The durable reservation
   * keeps it idempotent: an existing credential or an exchange in flight never starts another one. */
  async function establishOfflineCredential(
    actor: AdminActor,
    online: OnlineStaffGrant,
    sessionToken: string,
    diagnostic: AdminAuthenticationDiagnostic,
  ) {
    const scope = await core.tenants.getActiveAuthorizationScope({
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    });
    if (!scope || scope.shopDomain !== actor.shop) throw new Error('Offline installation changed');
    const currentGrantScopes = canonicalAdminAccessScopes(online.appScopes);
    const identity = await shopify.verify(sessionToken);
    const result = await bootstrapExpiringOfflineCredentials({
      credentials: core.credentials,
      identity: {
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        authorizationGeneration: scope.authorizationGeneration,
        authorizationEpoch: scope.authorizationEpoch,
        externalInstallationId: actor.installationId,
      },
      async exchange(shopDomain) {
        if (shopDomain !== actor.shop || identity.staffId !== actor.staffId || identity.sessionId !== actor.sessionId)
          throw new Error('Offline identity changed');
        const pair = await shopify.exchangeOffline(sessionToken, identity);
        const observed = await shopify.readInstallation({ shop: shopDomain, accessToken: pair.accessToken });
        if (
          observed.shop !== actor.shop ||
          observed.shopId !== actor.shopId ||
          observed.installationId !== actor.installationId ||
          JSON.stringify(canonicalAdminAccessScopes(observed.grantedScopes)) !== JSON.stringify(currentGrantScopes) ||
          JSON.stringify(canonicalAdminAccessScopes((pair.scopes ?? '').split(',').filter(Boolean))) !==
            JSON.stringify(canonicalAdminAccessScopes(observed.grantedScopes))
        )
          throw new Error('Offline installation grant mismatch');
        return pair;
      },
    });
    diagnostic(
      (
        {
          installed: 'OFFLINE_BOOTSTRAP_INSTALLED_SUCCEEDED',
          existing: 'OFFLINE_BOOTSTRAP_EXISTING_SUCCEEDED',
          busy: 'OFFLINE_BOOTSTRAP_BUSY',
          unresolved: 'OFFLINE_BOOTSTRAP_UNRESOLVED',
          inactive: 'OFFLINE_BOOTSTRAP_INACTIVE',
          rejected: 'OFFLINE_BOOTSTRAP_REJECTED',
        } as const
      )[result],
    );
    if (result === 'unresolved' || result === 'rejected' || result === 'inactive')
      throw new Error('Offline credential bootstrap unavailable');
  }

  const authenticate: AdminServices['authenticate'] = async (request, options = {}) => {
    const recovery = options.recoverFrom;
    const rejectedGrant = recovery && sessions.get(recovery)?.online;
    if (recovery) {
      if (recovery.expiresAtMs <= Date.now()) return null;
      if (!rejectedGrant) throw new AdminRecoveryAuthorityError();
      await assertRecoverable(recovery);
    }
    const correlationId = requestCorrelationId(request);
    const adminRoute = adminRouteOf(request);
    const route = adminRoute ? { adminRoute } : {};
    // A background installation refresh (#913) logs its outcome under the request that started it.
    const diagnostic: AdminAuthenticationDiagnostic = (authStage, detail) => {
      const record = adminAuthenticationLogRecord(authStage, correlationId, detail);
      logger[record.level]('admin_authentication', { ...record.details, ...route });
    };
    const authenticator = createAdminGrantAuthenticator<OnlineStaffGrant>(
      {
        verifySessionToken: shopify.verify,
        exchangeOnlineGrant: (token, identity) => shopify.exchangeOnline(token, identity),
        async confirmInstallation(observed) {
          const state = await core.tenants.getManagedInstallationState(observed.shop);
          return (
            !!state &&
            state.active &&
            state.shopId === observed.tenantShopId &&
            state.currentGeneration === observed.installationGeneration &&
            state.externalInstallationId === observed.installationId &&
            'gid://shopify/Shop/' + state.shopifyShopId === observed.shopId
          );
        },
        async readInstallation(online, budgetMs = INSTALLATION_READ_BUDGET_MS, readOptions = {}) {
          const readDeadline = Date.now() + budgetMs;
          if (recovery) return readRecoveredInstallation(online, readDeadline, diagnostic);
          // A background refresh (#913) reports one outcome stage itself; its inner success
          // stages would read as an inline installation read of the request that started it.
          return reconcileInstallation(online, readDeadline, readOptions.background ? () => {} : diagnostic);
        },
      },
      Date.now,
      diagnostic,
      authenticationCache,
    );
    const authenticated = await authenticator(request, options, rejectedGrant);
    if (!authenticated) return null;
    const { actor, grant: online, installation } = authenticated;
    const token = request.headers.get('Authorization')!.slice(7);
    sessions.set(actor, {
      online,
      token,
      request: new Request(request.url, { headers: request.headers }),
      correlationId,
      timeZone: installation.ianaTimezone || null,
    });
    if (!recovery && offlineBootstrap && actor.canRead)
      await establishOfflineCredential(actor, online, token, diagnostic);
    return actor;
  };

  return {
    authenticate,
    /** Signs the same request in again with a fresh online exchange and installation read. */
    async authenticateFresh(actor: AdminActor) {
      const request = sessions.get(actor)?.request;
      return request ? authenticate(request, { fresh: true }) : null;
    },
    active,
    grant,
    repeatRefusedRead,
    sessionToken: (actor: AdminActor) => sessions.get(actor)?.token ?? null,
    correlationId: (actor: AdminActor) => sessions.get(actor)?.correlationId,
    /** The store's IANA time zone, as Shopify reported it with this request's installation. */
    timeZone: (actor: AdminActor) => sessions.get(actor)?.timeZone ?? null,
    /** Signing setup exchanges through the same per-session single flight and publishes its grant,
     * so it neither overlaps another exchange nor strands requests on the token it revokes (#480). */
    exchangeOnline: (token: string, verified: Parameters<OnlineIdentity['exchangeOnline']>[1]) =>
      authenticationCache.exchange(
        adminGrantKey(verified),
        () => shopify.exchangeOnline(token, verified),
        (online) =>
          online.shop === verified.shop &&
          online.staffId === verified.staffId &&
          Number.isFinite(online.expiresAtMs) &&
          online.expiresAtMs > Date.now() &&
          Array.isArray(online.appScopes) &&
          Array.isArray(online.userScopes),
        Date.now,
      ),
  };
}
export type StaffSessions = ReturnType<typeof createStaffSessions>;
