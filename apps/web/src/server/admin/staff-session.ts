import { randomUUID } from 'node:crypto';
import { bootstrapExpiringOfflineCredentials, CREDENTIAL_MARGIN_MS } from '@insignia/application';
import { type DurableCore, ManagedInstallationError, type ManagedInstallationIdentity } from '@insignia/database';
import type { Observability, TrackUsage } from '@insignia/observability';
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
  sameGrantAuthority,
} from './auth.js';
import type { AdminActor, AdminServices } from './contracts.js';
import { adminRouteOf, requestCorrelationId } from './request-context.ts';

type OnlineIdentity = ReturnType<typeof createAdminOnlineIdentity>;
type StaffSession = {
  online: OnlineStaffGrant;
  token: string;
  /** Lets a later step confirm the same staff member with a fresh online exchange. */
  request: Request;
  correlationId: string;
  timeZone: string | null;
};

export function createStaffSessions({
  core,
  shopify,
  enrollUninstall,
  offlineBootstrap,
  logger,
  track,
}: {
  core: DurableCore;
  shopify: OnlineIdentity;
  enrollUninstall: ReturnType<typeof createAutomaticUninstallEnrollment>;
  offlineBootstrap: boolean;
  logger: Observability['logger'];
  track?: TrackUsage;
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
  /**
   * Every newer online exchange revokes the previous token, so another request's newer grant
   * replaces this one; a grant with different authority is never adopted.
   */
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
      !(actor.canRead || actor.canReadOrders)
    )
      throw new Error('Online staff grant unavailable');
    return online;
  }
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
  /**
   * Recovery cannot bootstrap, reenroll webhooks or reconcile an installation the original read
   * did not use.
   */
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
  async function reconcileInstallation(
    online: OnlineStaffGrant,
    readDeadline: number,
    succeeded: AdminAuthenticationDiagnostic,
  ): Promise<AdminInstallation> {
    // Capture durable state before provider IO: a stale observation may not reverse a generation
    // committed meanwhile.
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
    const { shopId, currentGeneration } = installed.state;
    // Before the event, which says whether it is a test store.
    const kept =
      provider.developmentStore !== null &&
      (await core.tenants.keepDevelopmentStore(shopId, currentGeneration, provider.developmentStore).then(
        () => true,
        () => false,
      ));
    if (!kept) logger.warn('development_store_not_saved', { shopId });
    if (installed.outcome !== 'REUSED')
      track?.(
        { shopId: installed.state.shopId, staffId: online.staffId },
        installed.outcome === 'CREATED' ? 'store_installed' : 'store_reinstalled',
        {},
      );
    await enrollUninstall(online, {
      shopId: installed.state.shopId,
      installationGeneration: installed.state.currentGeneration,
      externalInstallationId: provider.installationId,
      providerShopId: provider.shopId,
    }).catch((error: unknown) => {
      // A refused online token keeps its provider code so a revoked reused grant is replaced.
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
  /**
   * Any staff member who can read the app may bootstrap: the offline token carries the app's
   * scopes, not this person's permissions.
   */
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
          // A background refresh reports one outcome itself; inner success stages would read as
          // this request's own installation read.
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
    async authenticateFresh(actor: AdminActor) {
      const request = sessions.get(actor)?.request;
      return request ? authenticate(request, { fresh: true }) : null;
    },
    active,
    grant,
    call<T>(actor: AdminActor, run: () => Promise<T>) {
      return authenticationCache.call(adminGrantKey(actor), run);
    },
    sessionToken: (actor: AdminActor) => sessions.get(actor)?.token ?? null,
    correlationId: (actor: AdminActor) => sessions.get(actor)?.correlationId,
    timeZone: (actor: AdminActor) => sessions.get(actor)?.timeZone ?? null,
    /**
     * Shares the per-session single flight, so signing setup never overlaps another exchange or
     * strands requests on a revoked token.
     */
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
        (authStage) => logger.info('admin_authentication', { authStage, correlationId: randomUUID() }),
      ),
  };
}
export type StaffSessions = ReturnType<typeof createStaffSessions>;
