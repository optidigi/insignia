import { randomUUID } from 'node:crypto';
import type { ActivationReadinessPort } from '@insignia/application';
import { MerchantDraftSchema } from '@insignia/contracts';
import { createDurableCore, reportPoolClientErrors, sha256CanonicalJson } from '@insignia/database';
import { createObservability, databasePoolErrorReporter } from '@insignia/observability';
import {
  createActiveSubscriptionClient,
  createAdminOnlineIdentity,
  createCatalogImageReader,
  createCatalogReader,
  createCatalogTransport,
  createPartnerGraphqlTransport,
  resolveRuntimeReleaseProfile,
} from '@insignia/shopify';
import { loadArtworkStorageProfile } from '@insignia/storage';
import { createAutomaticUninstallEnrollment, inspectArtworkPrivately } from '@insignia/worker';
import { Pool } from 'pg';
import { loadCredentialKeys } from '../../../../worker/src/config.ts';
import { WEB_LOCKING_POOL_TIMEOUTS } from '../database-pool.ts';
import { createMerchantConfigService } from '../merchant-config.js';
import { createSignerClient, type SignerClient } from '../signer-client.ts';
import type { AdminActor, AdminServices } from './contracts.js';
import { createInspectionGate } from './inspection-gate.js';
import { createMerchantCatalog } from './merchant-catalog.ts';
import { createMerchantEntitlement, featurePolicy } from './merchant-entitlement.ts';
import { createMerchantMediaService, MerchantMediaError } from './merchant-media.js';
import { createMerchantPublicationPreviews } from './merchant-previews.js';
import { createMethodLibrary } from './methods.js';
import { createOrderPresentation } from './order-presentation.ts';
import { createMerchantPreferences } from './preferences.js';
import { createPublicationActivation } from './publication-activation.ts';
import { createPublicationAuthority } from './publication-authority.ts';
import { createPublicationPreparation } from './publication-preparation.ts';
import type { ReleaseVerificationCollector } from './release-evidence.js';
import { createAutomaticSigningProvision } from './signing-automatic.js';
import { createSigningOwnerAction, type SigningOwnerConfiguration } from './signing-owner-action.js';
import { createSigningPorts } from './signing-ports.ts';
import { createStaffSessions } from './staff-session.ts';
import { createStoreFunctionSetup } from './store-function-setup.ts';
import { createTechnicalReadiness } from './technical-readiness.ts';

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) throw new Error('Admin configuration incomplete');
  return value;
}

/** Production composition binds every request to an online staff grant and current M3 installation. */
export function createProductionAdminServices(
  env: NodeJS.ProcessEnv = process.env,
  databasePool?: Pool,
  // Inject only provider/entitlement time; identity and online grants keep real time.
  entitlementClock: () => Date = () => new Date(),
  // Server-owned capability only; never constructed from HTTP or environment JSON.
  activationReadiness?: Omit<ActivationReadinessPort, 'observeProjection'>,
  signingOwnerConfiguration?: SigningOwnerConfiguration,
  releaseCollector?: ReleaseVerificationCollector,
  // The separate signer process; defaults to its fixed private socket.
  signerClient: Pick<SignerClient, 'provision'> = createSignerClient(),
): AdminServices {
  const releaseProfile = resolveRuntimeReleaseProfile(env.INSIGNIA_RELEASE_PROFILE);
  const databaseUrl = required(env, 'DATABASE_URL');
  const apiKey = required(env, 'SHOPIFY_CLIENT_ID');
  const apiSecret = required(env, 'SHOPIFY_CLIENT_SECRET');
  const appOrigin = required(env, 'APP_URL');
  const appId = env.INSIGNIA_SHOPIFY_APP_ID;
  const appGid = appId && /^[1-9][0-9]*$/.test(appId) ? `gid://shopify/App/${appId}` : null;
  // A store's first publish deploys its Functions and creates its signing key (off: owner setup only).
  const storeSetup = env.INSIGNIA_STORE_SETUP_ENABLED === '1';
  const shopify = createAdminOnlineIdentity({ apiKey, apiSecret, hostName: new URL(appOrigin).host, fetchImpl: fetch });
  const offlineBootstrap = env.INSIGNIA_M7_BUYER_ENABLED === '1';
  // Owner decision 3: on unless explicitly switched off; each step still checks its own record.
  const publishReleaseRefresh = env.INSIGNIA_PUBLICATION_RELEASE_REFRESH !== '0';
  const credentialKeys = offlineBootstrap ? loadCredentialKeys(env) : undefined;
  const logger = createObservability().logger;
  // An injected pool belongs to its caller, which handles its errors.
  const core = createDurableCore(
    databasePool ??
      reportPoolClientErrors(
        new Pool({ connectionString: databaseUrl, ...WEB_LOCKING_POOL_TIMEOUTS }),
        databasePoolErrorReporter(logger, 'web-admin'),
      ),
    { credentialKeys },
  );
  const enrollUninstall = createAutomaticUninstallEnrollment({
    core,
    appOrigin,
    appClientId: apiKey,
    appSecret: apiSecret,
  });
  /** A refused publish names its failing preparation step (never a value) in the web log. */
  const preparationStopped = (preparationStage: string) => {
    try {
      logger.warn('publication_preparation_stopped', { preparationStage });
    } catch {
      /* Logging never changes the publish outcome. */
    }
  };
  const policy = featurePolicy(env);
  const partner =
    policy && appGid && env.INSIGNIA_PARTNER_ORGANIZATION_ID && env.INSIGNIA_PARTNER_ACCESS_TOKEN
      ? createActiveSubscriptionClient({
          now: entitlementClock,
          transport: createPartnerGraphqlTransport({
            organizationId: env.INSIGNIA_PARTNER_ORGANIZATION_ID,
            accessToken: env.INSIGNIA_PARTNER_ACCESS_TOKEN,
          }),
        })
      : null;
  const sessions = createStaffSessions({ core, shopify, enrollUninstall, offlineBootstrap, logger });
  const { active, grant } = sessions;
  const authority = createPublicationAuthority({
    core,
    sessions,
    releaseProfile,
    appClientId: apiKey,
    collector: releaseCollector,
    refreshDuringPublish: publishReleaseRefresh,
  });
  const storeFunctions = createStoreFunctionSetup({
    app: storeSetup && releaseCollector && appId ? { id: appId, clientId: apiKey } : null,
    sessions,
    storedRelease: authority.stored,
    logger,
  });
  const catalog = createMerchantCatalog(sessions, core.configs);
  const { billing, readEligibility, chooseFreeProduct } = createMerchantEntitlement({
    core,
    sessions,
    catalog,
    commerce:
      partner && policy && appGid ? { appId: appGid, appHandle: releaseProfile.app.appHandle, policy, partner } : null,
    now: entitlementClock,
  });
  // #656 O3: this web instance's one private decoder, shared by media uploads, preview capture and the
  // publish read-ahead, which inspects only while it is free.
  const inspection = createInspectionGate((bytes) =>
    inspectArtworkPrivately(required(env, 'ARTWORK_WORKER_READY_SOCKET'), bytes),
  );
  const previewStorage = () =>
    loadArtworkStorageProfile(required(env, 'ARTWORK_STORAGE_PROFILE'), {
      endpoint: required(env, 'ARTWORK_R2_ENDPOINT'),
      bucket: required(env, 'ARTWORK_R2_BUCKET'),
      prefix: required(env, 'ARTWORK_R2_PREFIX'),
    });
  const media =
    env.INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED === '1'
      ? createMerchantMediaService({
          appOrigin,
          store: core.merchantPreviews,
          storage: previewStorage,
          inspect: inspection.inspect,
          current: async (actor, expectedAuthority) => {
            await active(actor);
            grant(actor);
            if (expectedAuthority !== undefined) {
              const scope = await core.tenants.getActiveAuthorizationScope({
                shopId: actor.tenantShopId,
                installationGeneration: actor.installationGeneration,
              });
              if (!scope || sha256CanonicalJson(scope) !== expectedAuthority)
                throw new MerchantMediaError('AUTHORITY_CHANGED');
            }
          },
          product: (actor, productId) => catalog.get(actor, productId),
          draftImages: async (actor, productId) => {
            await active(actor);
            const record = await core.configs.getByProduct(actor.tenantShopId, productId.split('/').at(-1) ?? '');
            const draft = record ? MerchantDraftSchema.safeParse(record.draftValue) : null;
            await active(actor);
            return draft?.success ? (draft.data.selectedSetup?.product.images.map((image) => image.id) ?? []) : [];
          },
        })
      : undefined;
  const activation = createPublicationActivation({
    core,
    app: { appId, appClientId: apiKey },
    releaseProfile,
    sessions,
    authority,
    readiness: activationReadiness,
  });
  // Enable only after native schema, scoped role, inspector and cleanup composition qualify.
  const publicationPreviews =
    env.INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED === '1'
      ? createMerchantPublicationPreviews({
          store: core.merchantPreviews,
          storage: previewStorage,
          current: async (actor) => {
            await active(actor);
            grant(actor);
          },
          readProduct: (actor, productId, ahead) =>
            ahead ? catalog.product(actor, productId) : sessions.call(actor, () => catalog.product(actor, productId)),
          readUploadedImage: media
            ? (actor, productId, imageRevisionId) => media.readOriginal(actor, productId, imageRevisionId)
            : undefined,
          readImage: async (product, imageRevisionId, signal) =>
            (await createCatalogImageReader().read(product, imageRevisionId, signal))?.bytes ?? null,
          inspect: inspection.inspect,
          inspectAhead: inspection.inspectAhead,
        })
      : undefined;
  if (signingOwnerConfiguration && !appId) throw new Error('Signing configuration unavailable');
  const signingPorts = appId
    ? createSigningPorts({
        core,
        app: { appId, appClientId: apiKey, appOrigin },
        releaseProfile,
        shopify,
        sessions,
        signer: signerClient,
      })
    : undefined;
  const signingOwner =
    signingOwnerConfiguration && signingPorts
      ? {
          tenantShopId: signingOwnerConfiguration.binding.tenantShopId,
          action: createSigningOwnerAction(signingOwnerConfiguration, signingPorts),
        }
      : null;
  const automaticSigning =
    storeSetup && signingPorts
      ? createAutomaticSigningProvision(signingPorts, { onStopped: preparationStopped })
      : null;
  const service = createMerchantConfigService({
    core,
    catalog,
    capturePublicationPreviews: publicationPreviews?.capture,
    prefetchPublicationPreviews: publicationPreviews?.prefetch,
    eligibility: async (actor, draft, productId) => (await readEligibility(actor))(draft, productId),
    readEligibility,
    publication: (actor) => activation(actor).publications,
    activation,
    storePreparingUntil: storeFunctions.preparingUntil,
    async prepareDraft(actor) {
      // Starts a new store's Function wait early when its first Home view did not (spec §6.2).
      await storeFunctions.check(actor, 'draft');
    },
    preparePublication: createPublicationPreparation({
      storeFunctions,
      authority,
      sessions,
      signing: { owner: signingOwner, automatic: automaticSigning },
      onStopped: preparationStopped,
    }),
  });
  return {
    billing,
    async setupStatus(actor, prepare) {
      await active(actor);
      if (prepare) await storeFunctions.check(actor, 'draft');
      const hasPublishedProduct = await core.configs.hasPublished(actor.tenantShopId);
      const firstPublishedAt = hasPublishedProduct && (await core.configs.firstPublishedAt(actor.tenantShopId));
      await active(actor);
      const storePreparingUntilAt = storeFunctions.preparingUntil(actor);
      return {
        hasPublishedProduct,
        ...(firstPublishedAt ? { firstPublishedAt } : {}),
        ...(storePreparingUntilAt ? { storePreparingUntil: storePreparingUntilAt } : {}),
      };
    },
    appOrigin,
    media,
    preferences: createMerchantPreferences(core),
    async assertPurchaseAccess(actor) {
      await active(actor);
      grant(actor);
      if (!actor.canReadOrders || !actor.canReadArtwork || actor.expiresAtMs <= Date.now())
        throw new Error('Current merchant access required');
    },
    ...(signingOwner
      ? {
          signingOwner: {
            async prepare(actor: AdminActor, token: string) {
              await active(actor);
              grant(actor);
              return signingOwner.action.prepare(actor, token);
            },
            async start(actor: AdminActor, token: string) {
              await active(actor);
              grant(actor);
              return signingOwner.action.start(actor, token);
            },
            async status(actor: AdminActor) {
              await active(actor);
              grant(actor);
              return signingOwner.action.status(actor);
            },
          },
        }
      : {}),
    recordAuthenticationRejection(authStage) {
      logger.info('admin_authentication', { authStage, correlationId: randomUUID() });
    },
    recordConfigRejection({ action, code }) {
      logger.info('admin_config_rejected', { configAction: action, rejectionCode: code });
    },
    recordAdminFailure(adminFailure) {
      if (adminFailure.httpStatus !== undefined && adminFailure.httpStatus < 500)
        logger.warn('admin_request_failed', { adminFailure });
      else logger.error('admin_request_failed', { adminFailure });
    },
    recordPublicationTiming(publicationTiming) {
      logger.info('publication_request_timing', { publicationTiming });
    },
    recordConfigTiming(configTiming) {
      logger.info('config_request_timing', { configTiming });
    },
    authenticate: sessions.authenticate,
    inspectReadiness: createTechnicalReadiness({
      core,
      app: { appId, appClientId: apiKey },
      sessions,
      storedRelease: authority.stored,
      commercialConfigured: partner !== null && policy !== null && appGid !== null,
    }),
    async shopTimeZone(actor) {
      await active(actor);
      grant(actor);
      const zone = sessions.timeZone(actor);
      if (!zone) throw new Error('Trusted merchant calendar unavailable');
      return zone;
    },
    ...createOrderPresentation(sessions),
    catalog: { list: catalog.list, get: catalog.get, identity: catalog.identity },
    configs: {
      ...service,
      chooseFreeProduct,
      publish: (actor, productId, data) =>
        authority.whilePublishing(actor, () => service.publish(actor, productId, data)),
    },
    methods: createMethodLibrary(core, {
      currency: async (actor) => {
        await active(actor);
        const online = grant(actor);
        const currency = await createCatalogReader(
          createCatalogTransport({ shop: actor.shop, accessToken: online.accessToken, fetchImpl: fetch }),
        ).shopCurrency();
        await active(actor);
        grant(actor);
        return currency;
      },
    }),
  };
}
