import {
  CREDENTIAL_MARGIN_MS,
  type CustomerArtworkNotificationStore,
  createCustomerArtworkLinks,
  createCustomerArtworkNotificationDelivery,
} from '@insignia/application';
import { createDurableCore, reportPoolClientErrors } from '@insignia/database';
import { databasePoolErrorReporter, type TrackUsage } from '@insignia/observability';
import { createCustomerArtworkRecipientReader } from '@insignia/shopify';
import { Pool } from 'pg';
import { loadCredentialKeys } from '../../../../worker/src/config.ts';
import { createCloudflareCustomerArtworkSender } from '../../../../worker/src/customer-artwork-email.ts';
import { loadCustomerArtworkEmailProfile } from '../../../../worker/src/customer-artwork-email-profile.ts';
import { webObservability } from '../observability.ts';
import { webUsage } from '../usage.ts';
import { inQualifiedScope, loadCustomerEmailQualification } from './notification-qualification.ts';
import { createCustomerArtworkNotificationRunner } from './notification-runner.ts';
import { createCustomerArtworkRuntimeView } from './view.ts';

/**
 * Development mode never reads a customer address, and only listed or new-since notices are
 * eligible, so enabling never backfills. Undefined when nothing is.
 */
export function developmentNoticeEligibility(
  env: NodeJS.ProcessEnv,
): ((notice: { notificationId: string; createdAt?: Date }) => boolean) | undefined {
  const rawIds: unknown = env.INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_NOTICES
    ? JSON.parse(env.INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_NOTICES)
    : [];
  if (
    !Array.isArray(rawIds) ||
    rawIds.length > 10 ||
    rawIds.some(
      (id) => typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id),
    )
  )
    throw new Error('CUSTOMER_EMAIL_DEVELOPMENT_ALLOCATION_INVALID');
  const allowed = new Set<string>(rawIds);
  const sinceText = env.INSIGNIA_CUSTOMER_EMAIL_DEVELOPMENT_SINCE;
  let since: number | undefined;
  if (sinceText !== undefined) {
    since = Date.parse(sinceText);
    if (!Number.isFinite(since) || new Date(since).toISOString() !== sinceText)
      throw new Error('CUSTOMER_EMAIL_DEVELOPMENT_ALLOCATION_INVALID');
  }
  if (!allowed.size && since === undefined) return undefined;
  return (notice) =>
    allowed.has(notice.notificationId) ||
    (since !== undefined && notice.createdAt instanceof Date && notice.createdAt.getTime() >= since);
}

/** Reports each email that was sent, for its store. */
export function reportSentNotifications(
  store: Pick<CustomerArtworkNotificationStore, 'pendingNotifications' | 'settleNotification'>,
  track: TrackUsage,
): Pick<CustomerArtworkNotificationStore, 'pendingNotifications' | 'settleNotification'> {
  let shops = new Map<string, string>();
  return {
    async pendingNotifications(limit) {
      const notices = await store.pendingNotifications(limit);
      shops = new Map(notices.map(({ notificationId, shopId }) => [notificationId, shopId]));
      return notices;
    },
    async settleNotification(notificationId, state, receipt) {
      await store.settleNotification(notificationId, state, receipt);
      const shopId = shops.get(notificationId);
      if (state === 'SENT' && shopId) track({ shopId }, 'artwork_email_sent', {}, { once: notificationId });
    },
  };
}

type Runtime =
  | { state: 'disabled' | 'unavailable'; reason?: string }
  | { state: 'configured'; runner: ReturnType<typeof createCustomerArtworkNotificationRunner> };
let pending: Promise<Runtime> | undefined;
export function ensureCustomerArtworkNotificationRuntime(env: NodeJS.ProcessEnv = process.env): Promise<Runtime> {
  if (env.INSIGNIA_CUSTOMER_EMAIL_ENABLED !== '1' || !env.CUSTOMER_ARTWORK_EMAIL_PROFILE)
    return Promise.resolve({ state: 'disabled' });
  const profilePath = env.CUSTOMER_ARTWORK_EMAIL_PROFILE;
  pending ??= (async (): Promise<Runtime> => {
    let core: ReturnType<typeof createDurableCore> | undefined;
    try {
      if (!env.APP_URL || !env.DATABASE_URL || !env.SHOPIFY_CLIENT_SECRET || !env.SHOPIFY_CLIENT_ID)
        throw new Error('CUSTOMER_EMAIL_CONFIGURATION');
      const profile = await loadCustomerArtworkEmailProfile(profilePath, {
        appOrigin: env.APP_URL,
        artifactRoot: process.cwd(),
      });
      const expected = {
        accountId: profile.accountId,
        appOrigin: profile.appOrigin,
        appClientId: env.SHOPIFY_CLIENT_ID,
        artifactRoot: process.cwd(),
      };
      const qualification = async () => {
        if (!env.CUSTOMER_ARTWORK_EMAIL_QUALIFICATION_PROFILE)
          throw new Error('CUSTOMER_EMAIL_QUALIFICATION_UNAVAILABLE');
        return loadCustomerEmailQualification(env.CUSTOMER_ARTWORK_EMAIL_QUALIFICATION_PROFILE, expected);
      };
      if (profile.mode === 'customer') await qualification();
      const developmentEligible = developmentNoticeEligibility(env);
      core = createDurableCore(
        reportPoolClientErrors(
          new Pool({
            connectionString: env.DATABASE_URL,
            max: 2,
            allowExitOnIdle: true,
            connectionTimeoutMillis: 5000,
            query_timeout: 10000,
            statement_timeout: 10000,
          }),
          databasePoolErrorReporter(webObservability.logger, 'web-notification'),
        ),
        profile.mode === 'customer' ? { credentialKeys: loadCredentialKeys(env) } : {},
      );
      const owned = core;
      const activeInstallation = async (scope: { shopId: string; installationGeneration: string }) =>
        Boolean(
          await owned.tenants.getActiveProviderScope({
            shopId: scope.shopId,
            installationGeneration: scope.installationGeneration,
          }),
        );
      let activeSignal: AbortSignal | undefined;
      const fetchImpl: typeof fetch = (url, init) =>
        fetch(url, {
          ...init,
          signal: activeSignal ? AbortSignal.any([activeSignal, ...(init?.signal ? [init.signal] : [])]) : init?.signal,
        });
      const recipient = createCustomerArtworkRecipientReader({
        fetchImpl,
        credentials: {
          async acquire(target) {
            const scope = await owned.tenants.getActiveAuthorizationScope(target);
            if (!scope) return { kind: 'inactive' };
            const credential = await owned.credentials.readUsable({
              ...scope,
              minimumRemainingMs: CREDENTIAL_MARGIN_MS,
            });
            const metadata = await owned.credentials.metadata(target);
            if (!credential || !metadata?.scopes || !new Set(metadata.scopes.split(/[ ,]+/)).has('read_orders'))
              return { kind: 'temporarily_unavailable' };
            const current = await owned.tenants.getActiveAuthorizationScope(target);
            if (
              !current ||
              current.authorizationGeneration !== scope.authorizationGeneration ||
              current.authorizationEpoch !== scope.authorizationEpoch
            )
              return { kind: 'inactive' };
            return {
              kind: 'usable',
              shopDomain: scope.shopDomain,
              accessToken: credential.accessToken,
              authorizationBinding: JSON.stringify([scope.authorizationGeneration, scope.authorizationEpoch]),
              accessExpiresAt: credential.accessExpiresAt,
            };
          },
        },
      });
      const sender = createCloudflareCustomerArtworkSender({
        profile,
        fetchImpl,
        ...(profile.mode === 'customer'
          ? {
              assertCustomerSending: async (scope) => {
                if (!(await inQualifiedScope(await qualification(), scope, activeInstallation)))
                  throw new Error('CUSTOMER_EMAIL_RECIPIENT_UNAVAILABLE');
              },
            }
          : {}),
      });
      const links = createCustomerArtworkLinks({
        store: owned.customerArtwork,
        secret: env.SHOPIFY_CLIENT_SECRET,
        appOrigin: profile.appOrigin,
      });
      const customerView = await createCustomerArtworkRuntimeView({ core: owned, links, env });
      if (!customerView) throw new Error('CUSTOMER_EMAIL_PORTAL_UNAVAILABLE');
      const readyLinks = {
        ...links,
        async issue(...args: Parameters<typeof links.issue>) {
          const link = await links.issue(...args);
          const capability = new URLSearchParams(new URL(link.url).hash.slice(1)).get('capability');
          if (!capability) throw new Error('CUSTOMER_EMAIL_PORTAL_UNAVAILABLE');
          await customerView(capability);
          return link;
        },
      };
      const store = {
        ...owned.customerArtwork,
        async pendingNotifications(limit: number) {
          if (profile.mode === 'development' && !developmentEligible) return [];
          const selected = await owned.customerArtwork.pendingNotifications(
            profile.mode === 'development' ? 100 : limit,
          );
          if (profile.mode === 'development')
            return selected.filter((notice) => developmentEligible?.(notice)).slice(0, limit);
          const approved = await qualification();
          const inScope: typeof selected = [];
          for (const notice of selected) {
            if (inScope.length >= limit) break;
            if (await inQualifiedScope(approved, notice, activeInstallation)) inScope.push(notice);
          }
          return inScope;
        },
      };
      const delivery = createCustomerArtworkNotificationDelivery({
        store: { ...store, ...reportSentNotifications(store, webUsage.track) },
        links: readyLinks,
        sender,
        recipients: {
          async read(scope, orderId) {
            if (profile.mode === 'development') return 'insignia@optidigi.nl';
            if (!(await inQualifiedScope(await qualification(), scope, activeInstallation)))
              throw new Error('CUSTOMER_EMAIL_RECIPIENT_UNAVAILABLE');
            const email = await recipient.read({ ...scope, orderId });
            if (!email) throw new Error('CUSTOMER_EMAIL_RECIPIENT_UNAVAILABLE');
            return email;
          },
        },
      });
      const runner = createCustomerArtworkNotificationRunner({
        async deliver(signal) {
          activeSignal = signal;
          try {
            const result = await delivery.deliverPending(1);
            if (result.sent) webObservability.logger.info('customer_artwork_notification', { count: result.sent });
            const unsent = (result.deferred ?? 0) + (result.uncertain ?? 0);
            // A later attempt, the dashboard or the monitor's count of waiting emails takes it from here.
            if (unsent) webObservability.logger.warn('customer_artwork_notification', { count: unsent });
            return { ...result, ...(unsent ? { unavailable: true } : {}) };
          } finally {
            activeSignal = undefined;
          }
        },
        close: () => owned.close(),
        onUnavailable: () =>
          webObservability.logger.error('customer_artwork_notification', {
            errorClass: 'CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE',
          }),
      });
      runner.start();
      process.once('beforeExit', () => {
        void runner.stop().catch(() =>
          webObservability.logger.error('customer_artwork_notification', {
            errorClass: 'CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE',
          }),
        );
      });
      return { state: 'configured', runner };
    } catch {
      await core?.close();
      webObservability.logger.error('customer_artwork_notification', {
        errorClass: 'CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE',
      });
      return { state: 'unavailable', reason: 'CUSTOMER_EMAIL_RUNTIME_UNAVAILABLE' };
    }
  })();
  return pending;
}
