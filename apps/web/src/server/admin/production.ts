import { randomUUID } from 'node:crypto';
import * as signingApplication from '@insignia/application';
import {
  type ActivationReadinessPort,
  bindProviderSubscription,
  bootstrapExpiringOfflineCredentials,
  type EntitlementPolicyConfig,
  localDay,
  projectEntitlement,
  validEntitlementPolicy,
} from '@insignia/application';
import type { MerchantDraft } from '@insignia/contracts';
import { MerchantDraftSchema } from '@insignia/contracts';
import {
  createDurableCore,
  ManagedInstallationError,
  type ManagedInstallationIdentity,
  reportPoolClientErrors,
  sha256CanonicalJson,
} from '@insignia/database';
import { createObservability, databasePoolErrorReporter, type FunctionBlockingStage } from '@insignia/observability';
import {
  canonicalAdminAccessScopes,
  createActiveSubscriptionClient,
  createAdminOnlineIdentity,
  createCatalogImageReader,
  createCatalogReader,
  createCatalogTransport,
  createFunctionOwnershipReconciler,
  createOrderPresentationTransport,
  createPartnerGraphqlTransport,
  createPublicationAdminAdapter,
  createPublicationAdminHttpTransport,
  createShopifyAvailabilityHoldV3Port,
  expectedFunctionOwnership,
  INSTALLATION_READ_BUDGET_MS,
  type OnlineStaffGrant,
  readOrderPresentation,
  resolveRuntimeReleaseProfile,
  type CatalogProduct as ShopifyCatalogProduct,
  type UninstallSubscriptionError,
} from '@insignia/shopify';
import { loadArtworkStorageProfile } from '@insignia/storage';
import { createAutomaticUninstallEnrollment, inspectArtworkPrivately } from '@insignia/worker';
import { Pool } from 'pg';
import { loadCredentialKeys } from '../../../../worker/src/config.ts';
import { RELEASE_FRESHNESS_MS } from '../buyer/release-refresh.ts';
import { createMerchantConfigService, type Eligibility } from '../merchant-config.js';
import { createSignerClient, type SignerClient } from '../signer-client.ts';
import {
  type AdminAuthenticationDiagnostic,
  type AdminInstallation,
  AdminInstallationReconciliationError,
  AdminRecoveryAuthorityError,
  adminAuthenticationLogRecord,
  adminGrantKey,
  createAdminAuthenticationCache,
  createAdminGrantAuthenticator,
  PUBLICATION_GRANT_MARGIN_MS,
  sameGrantAuthority,
} from './auth.js';
import { createMerchantBillingReader } from './billing.js';
import { type CatalogListInput, filteredCatalogPage } from './catalog-query.js';
import type { AdminActor, AdminServices, CatalogProduct } from './contracts.js';
import { type AutomaticFunctionResult, ensureStoreFunctions } from './function-automatic.js';
import { createInspectionGate } from './inspection-gate.js';
import { createMerchantMediaService, MerchantMediaError } from './merchant-media.js';
import { createMerchantPublicationPreviews } from './merchant-previews.js';
import { createMethodLibrary } from './methods.js';
import { createMerchantPreferences } from './preferences.js';
import { productSummary } from './product-summary.js';
import { type FeatureRules, publicationEligibility } from './publication-features.ts';
import {
  createPublicationReleaseRefresh,
  lastingReleaseRecords,
  PUBLICATION_RELEASE_REFRESH_AFTER_MS,
  releaseLifeStartedAt,
} from './publication-release.ts';
import { prepareSigningForPublication } from './publication-signing.ts';
import { publicationCall, publicationStage } from './publication-timing.js';
import {
  createBoundProductionActivationReadiness,
  createDemandDrivenReleaseReader,
  type ReleaseVerificationCollector,
} from './release-evidence.js';
import { adminRouteOf, requestCorrelationId } from './request-context.ts';
import { createAutomaticSigningProvision } from './signing-automatic.js';
import { createSigningOwnerAction, type SigningOwnerConfiguration } from './signing-owner-action.js';

type DurableCoreReleaseReader = ReturnType<typeof createDemandDrivenReleaseReader>;

/** The publish-path Function states worth a log line (spec §6.2); present and unread stores log nothing. */
const FUNCTION_BLOCKING_LOG: Partial<Record<AutomaticFunctionResult['state'], FunctionBlockingStage>> = {
  CREATED: 'CREATED_NON_BLOCKING',
  WAITING: 'WAITING',
  PROMOTED: 'PROMOTED',
  STOPPED: 'STOPPED',
  OWNER_ACTION_REQUIRED: 'OWNER_ACTION_REQUIRED',
};

function project(value: ShopifyCatalogProduct): CatalogProduct {
  const imageRecords: { id: string; image: ShopifyCatalogProduct['image'] }[] = [
    { id: `product_${value.id.split('/').at(-1)}`, image: value.image },
    ...value.variants.map((item) => ({ id: `variant_${item.id.split('/').at(-1)}`, image: item.image })),
    ...(value.images ?? []).map((item) => ({ id: item.revisionId, image: item.image })),
  ];
  const images = imageRecords.flatMap(({ id, image }) =>
    image?.width && image?.height
      ? [{ id, url: image.url, width: image.width, height: image.height, alt: image.alt ?? '' }]
      : [],
  );
  return {
    id: value.id,
    title: value.title,
    status: value.status,
    imageUrl: value.image?.url ?? null,
    variants: value.variants.map((item) => ({
      id: item.id,
      title: item.title,
      imageUrl: item.image?.url ?? null,
      selectedOptions: item.selectedOptions,
    })),
    variantsTruncated: value.variantsTruncated,
    ...(value.variantsCount === undefined ? {} : { variantsCount: value.variantsCount }),
    ...(images.length || value.images !== undefined ? { images } : {}),
    ...(value.imagesTruncated === undefined ? {} : { imagesTruncated: value.imagesTruncated }),
    ...(value.options === undefined ? {} : { options: value.options }),
    ...(value.tags === undefined ? {} : { tags: value.tags }),
    ...(value.collections === undefined
      ? {}
      : { collections: value.collections, collectionsTruncated: value.collectionsTruncated }),
  };
}
function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) throw new Error('Admin configuration incomplete');
  return value;
}
function featurePolicy(env: NodeJS.ProcessEnv): { catalog: EntitlementPolicyConfig; features: FeatureRules } | null {
  if (!env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON || !env.INSIGNIA_M5_FEATURES_JSON) return null;
  const catalog = JSON.parse(env.INSIGNIA_M5_ENTITLEMENT_POLICY_JSON) as EntitlementPolicyConfig;
  const features = JSON.parse(env.INSIGNIA_M5_FEATURES_JSON) as FeatureRules;
  if (
    !catalog ||
    !validEntitlementPolicy(catalog) ||
    !features ||
    ['base', 'required', 'logoLater', 'options', 'pricing'].some(
      (key) => typeof features[key as keyof FeatureRules] !== 'string' || !features[key as keyof FeatureRules],
    )
  )
    throw new Error('Admin entitlement policy invalid');
  return { catalog, features };
}

/** The reviewed input-query fingerprints of this source's Functions, used where no release record applies. */
const LEGACY_TRANSFORM_QUERY_SHA256 = '02ab5bcee805fba94dff9309a2e55cb1998651ca42fdba8564872ba891fd16ac';
const LEGACY_VALIDATION_QUERY_SHA256 = '5867e61f07dbb4d6417df401b5ffbc47f0175eca1d00f7792621150713b18d7e';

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
  const appGid = appId && /^[1-9][0-9]*$/.test(appId) ? 'gid://shopify/App/' + appId : null;
  // A store's first publish deploys its Functions and creates its signing key (off: owner setup only).
  const storeSetup = env.INSIGNIA_STORE_SETUP_ENABLED === '1';
  const shopify = createAdminOnlineIdentity({ apiKey, apiSecret, hostName: new URL(appOrigin).host, fetchImpl: fetch });
  const offlineBootstrap = env.INSIGNIA_M7_BUYER_ENABLED === '1';
  // Owner decision 3: on unless explicitly switched off; each step still checks its own record.
  const publishReleaseRefresh = env.INSIGNIA_PUBLICATION_RELEASE_REFRESH !== '0';
  const credentialKeys = offlineBootstrap ? loadCredentialKeys(env) : undefined;
  const authenticationLogger = createObservability().logger;
  // An injected pool belongs to its caller, which handles its errors.
  const core = createDurableCore(
    databasePool ??
      reportPoolClientErrors(
        new Pool({ connectionString: databaseUrl }),
        databasePoolErrorReporter(authenticationLogger, 'web-admin'),
      ),
    { credentialKeys },
  );
  const enrollUninstall = createAutomaticUninstallEnrollment({
    core,
    appOrigin,
    appClientId: apiKey,
    appSecret: apiSecret,
  });
  const grants = new WeakMap<AdminActor, OnlineStaffGrant>();
  const requestTokens = new WeakMap<AdminActor, string>();
  /** The URL and headers an actor authenticated with, so a later step can confirm the same staff member with a
   * fresh online exchange (a new store's first Function creation from a draft write, spec §6.2). */
  const authenticatedRequests = new WeakMap<AdminActor, Request>();
  const merchantTimezones = new WeakMap<AdminActor, string>();
  /** A refused publish names its failing preparation step (never a value) in the web log. */
  const preparationStopped = (preparationStage: string) => {
    try {
      authenticationLogger.warn('publication_preparation_stopped', { preparationStage });
    } catch {
      /* Logging never changes the publish outcome. */
    }
  };
  // One web instance: verified grants and fenced installation observations are reused per process.
  const authenticationCache = createAdminAuthenticationCache<OnlineStaffGrant>();
  const activations = new WeakMap<AdminActor, ReturnType<typeof core.productionActivations.create>>();
  const verifications = new WeakMap<AdminActor, DurableCoreReleaseReader>();
  const refreshReaders = new WeakMap<AdminActor, DurableCoreReleaseReader>();
  const verified = new WeakMap<AdminActor, NonNullable<Awaited<ReturnType<DurableCoreReleaseReader['read']>>>>();
  const collecting = new Map<string, Promise<string | null>>();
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
    let online = grants.get(actor);
    const latest = authenticationCache.grants.get(adminGrantKey(actor))?.grant;
    if (online && latest && latest !== online && sameGrantAuthority(latest, online)) {
      online = latest;
      grants.set(actor, latest);
    }
    if (
      !online ||
      online.expiresAtMs <= Date.now() + PUBLICATION_GRANT_MARGIN_MS ||
      online.shop !== actor.shop ||
      !actor.canRead
    )
      throw new Error('Online staff grant unavailable');
    return online;
  }
  /** The actor's demand-driven release reader. `refreshAhead` (the publish's background refresh) treats a
   * record older than PUBLICATION_RELEASE_REFRESH_AFTER_MS as missing, so it collects ahead of expiry; a step's
   * reader treats one that lapses within PUBLICATION_STEP_RELEASE_LEAD_MS as missing. Both share
   * `collecting`, so one shop has one collection in flight. */
  async function releaseReader(actor: AdminActor, refreshAhead: boolean): Promise<DurableCoreReleaseReader | null> {
    const readers = refreshAhead ? refreshReaders : verifications;
    const cached = readers.get(actor);
    if (cached) return cached;
    const collector = releaseCollector;
    if (!collector) return null;
    const online = grant(actor);
    const scope = await core.tenants.getActiveAuthorizationScope({
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    });
    if (!scope) return null;
    const deadlineMs = Math.min(actor.expiresAtMs, online.expiresAtMs - 30_000, Date.now() + 300_000);
    const reader = createDemandDrivenReleaseReader({
      releaseProfile: releaseProfile.name,
      records: refreshAhead
        ? {
            read: (request) =>
              core.trustedReleaseRecords.read({
                ...request,
                now: new Date(+request.now + RELEASE_FRESHNESS_MS - PUBLICATION_RELEASE_REFRESH_AFTER_MS),
              }),
          }
        : // A step reuses a record only while it outlasts the step's writes; else it collects or joins.
          lastingReleaseRecords(core.trustedReleaseRecords),
      // A collection on a publish request is its own timing span; a background refresh has none.
      collector: refreshAhead
        ? collector
        : { collect: (request) => publicationStage('release-collect', () => collector.collect(request)) },
      binding: {
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        appClientId: apiKey,
        authorizationGeneration: scope.authorizationGeneration,
        authorizationEpoch: scope.authorizationEpoch,
        externalInstallationId: actor.installationId,
      },
      deadline: () => deadlineMs,
      inFlight: collecting,
      // A step that joined a collection it did not start (usually the background refresh) and got no
      // record collects once on its own, as it would have without the refresh.
      collectAfterJoinedMiss: !refreshAhead,
      async isCurrent() {
        await active(actor);
        grant(actor);
        const managed = await core.tenants.getManagedInstallationState(actor.shop);
        if (
          !managed?.active ||
          managed.shopId !== actor.tenantShopId ||
          managed.currentGeneration !== actor.installationGeneration ||
          managed.externalInstallationId !== actor.installationId
        )
          throw new Error('Publication installation changed');
        const current = await core.tenants.getActiveAuthorizationScope({
          shopId: actor.tenantShopId,
          installationGeneration: actor.installationGeneration,
        });
        if (
          current?.authorizationGeneration !== scope.authorizationGeneration ||
          current.authorizationEpoch !== scope.authorizationEpoch
        )
          throw new Error('Publication authorization changed');
      },
    });
    readers.set(actor, reader);
    return reader;
  }
  async function verifyPublicationRelease(actor: AdminActor): Promise<boolean> {
    if (!releaseCollector) return true; // Existing passive gates still deny absent authority.
    await active(actor);
    grant(actor);
    const reader = await releaseReader(actor, false);
    if (!reader) return false;
    const evidence = await reader.read({
      scope: { shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration, appClientId: apiKey },
      expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
      now: new Date(),
    });
    if (evidence) verified.set(actor, evidence);
    else verified.delete(actor);
    return evidence !== null;
  }
  /** While a publish is in progress its release record is kept fresh off the request path; each
   * step still verifies its own record (above) and the write gate still uses that step's evidence. */
  const publicationRelease = createPublicationReleaseRefresh<AdminActor>({
    async refresh(actor) {
      await active(actor);
      grant(actor);
      const reader = await releaseReader(actor, true);
      const evidence = reader
        ? await reader.read({
            scope: {
              shopId: actor.tenantShopId,
              installationGeneration: actor.installationGeneration,
              appClientId: apiKey,
            },
            expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
            now: new Date(),
          })
        : null;
      // Timed from the record's attested life, which can be shorter than 30 s from its observation.
      return evidence ? releaseLifeStartedAt(evidence.record.attestation) : null;
    },
    async observedAt(actor) {
      const evidence = await core.trustedReleaseRecords.read({
        scope: {
          shopId: actor.tenantShopId,
          installationGeneration: actor.installationGeneration,
          appClientId: apiKey,
        },
        expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
        now: new Date(),
      });
      return evidence ? releaseLifeStartedAt(evidence.record.attestation) : null;
    },
  });
  /** `ready` when the store's cart transform and validation block, deploying both without blocking if it has
   * neither and turning blocking on once the new-store wait has passed (spec §6.2); `preparing` until then,
   * with the time a publish can turn blocking on. A fresh release record already attests them, so it costs
   * no provider read then. */
  type StoreFunctions =
    /** `interrupted`: creating or promoting stopped part-way; the next publish resumes from the store. */
    { status: 'ready' | 'unavailable' | 'interrupted' } | { status: 'preparing'; readyAt: string };
  type FunctionSetupMode = 'draft' | 'publish';
  const functionSetups = new Map<string, { mode: FunctionSetupMode; result: Promise<StoreFunctions> }>();
  /** Stores whose first draft write already found or created their Functions in this process. */
  const draftFunctionsStarted = new Set<string>();
  /** One Functions check per store at a time, so concurrent draft writes and publishes never write twice. A
   * publish that finds a draft write's check running waits for it, then checks for itself. */
  function storeFunctions(actor: AdminActor, mode: FunctionSetupMode): Promise<StoreFunctions> {
    const key = `${actor.tenantShopId}:${actor.installationGeneration}`;
    const current = functionSetups.get(key);
    if (current && (current.mode === mode || mode === 'draft')) return current.result;
    const entry = {
      mode,
      result: (async () => {
        await current?.result.catch(() => undefined);
        return checkStoreFunctions(actor, mode);
      })().finally(() => {
        if (functionSetups.get(key) === entry) functionSetups.delete(key);
      }),
    };
    functionSetups.set(key, entry);
    return entry.result;
  }
  async function checkStoreFunctions(actor: AdminActor, mode: FunctionSetupMode): Promise<StoreFunctions> {
    const key = `${actor.tenantShopId}:${actor.installationGeneration}`;
    if (!storeSetup || !releaseCollector || !appId || !actor.canEdit) return { status: 'ready' };
    if (mode === 'draft' && draftFunctionsStarted.has(key)) return { status: 'ready' };
    await active(actor);
    grant(actor);
    const fresh = await core.trustedReleaseRecords.read({
      scope: { shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration, appClientId: apiKey },
      expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
      now: new Date(),
    });
    if (fresh) {
      draftFunctionsStarted.add(key);
      return { status: 'ready' };
    }
    const tenant = {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
      appId,
      shopifyShopId: actor.shopId,
    };
    // A draft write may run on a reused grant and installation observation. Before it creates a new store's
    // Functions it confirms the same staff member with a fresh online exchange, as a publish does, and
    // every later write of this check uses that fresher authority.
    let authority = actor;
    const confirmCreation = async () => {
      const request = authenticatedRequests.get(actor);
      const confirmed = request ? await services.authenticate(request, { fresh: true }) : null;
      if (
        !confirmed ||
        !confirmed.canEdit ||
        confirmed.expiresAtMs <= Date.now() ||
        confirmed.shop !== actor.shop ||
        confirmed.shopId !== actor.shopId ||
        confirmed.staffId !== actor.staffId ||
        confirmed.sessionId !== actor.sessionId ||
        confirmed.tenantShopId !== actor.tenantShopId ||
        confirmed.installationId !== actor.installationId ||
        confirmed.installationGeneration !== actor.installationGeneration
      )
        return false;
      authority = confirmed;
      return true;
    };
    const transport = createPublicationAdminHttpTransport({
      credentials: {
        async acquire(input) {
          if (input.shopId !== tenant.shopId || input.installationGeneration !== tenant.installationGeneration)
            return { kind: 'inactive' as const };
          let online: OnlineStaffGrant;
          try {
            await active(authority);
            online = grant(authority);
          } catch {
            return { kind: 'inactive' as const };
          }
          return {
            kind: 'usable' as const,
            shopDomain: online.shop,
            accessToken: online.accessToken,
            accessExpiresAt: new Date(online.expiresAtMs),
          };
        },
      },
    });
    try {
      const result = await ensureStoreFunctions({
        tenant,
        // Live Admin does not return input queries (observation v2); the release record stays the gate.
        expected: {
          appKey: apiKey,
          observationVersion: 2,
          transformInputQuerySha256: LEGACY_TRANSFORM_QUERY_SHA256,
          validationInputQuerySha256: LEGACY_VALIDATION_QUERY_SHA256,
        },
        transport,
        clock: () => new Date(),
        async verifyAuthority() {
          await active(authority);
          const current = grant(authority);
          return new Date(Math.min(Date.now() + 25_000, current.expiresAtMs - 30_000, authority.expiresAtMs));
        },
        mode,
        // A publish has just had its own fresh exchange; only a draft write confirms before creating.
        ...(mode === 'draft' ? { confirmCreation } : {}),
      });
      if (['CREATED', 'DEFERRED', 'PRESENT', 'PROMOTED', 'WAITING'].includes(result.state))
        draftFunctionsStarted.add(key);
      const stage = FUNCTION_BLOCKING_LOG[result.state];
      if (stage) {
        try {
          authenticationLogger[result.state === 'PROMOTED' || result.state === 'CREATED' ? 'info' : 'warn'](
            'store_functions_blocking',
            { functionBlockingStage: stage },
          );
        } catch {
          /* Logging never changes the publish or draft outcome. */
        }
      }
      if (result.state === 'CREATED' || result.state === 'WAITING')
        return { status: 'preparing', readyAt: result.readyAt };
      // An unreadable state is left to verification, which reads with the store's own token.
      return {
        status:
          result.state === 'PRESENT' || result.state === 'PROMOTED' || result.state === 'UNREAD'
            ? 'ready'
            : result.state === 'STOPPED'
              ? 'interrupted'
              : 'unavailable',
      };
    } catch {
      return { status: 'unavailable' };
    }
  }
  function publicationAuthorityFresh(actor: AdminActor) {
    if (!releaseCollector) return true;
    const evidence = verified.get(actor);
    const at = Date.now();
    const observed = Date.parse(evidence?.record.attestation.observedAt ?? '');
    const expires = Date.parse(evidence?.record.attestation.expiresAt ?? '');
    return (
      actor.expiresAtMs > at && Number.isFinite(observed) && observed <= at && at - observed <= 30_000 && at < expires
    );
  }

  const billing =
    partner && policy && appGid
      ? createMerchantBillingReader({
          appId: appGid,
          appHandle: releaseProfile.app.appHandle,
          policy: policy.catalog,
          now: entitlementClock,
          readFreeProduct: (actor) =>
            core.preferences.readFreeProduct(actor.tenantShopId, actor.installationGeneration),
          async current(actor) {
            await active(actor);
            grant(actor);
          },
          async read(actor) {
            const raw = await partner.read({ appId: appGid, shopId: actor.shopId });
            const bound = await bindProviderSubscription(
              raw,
              {
                appId: appGid,
                shopId: actor.shopId,
                tenantShopId: actor.tenantShopId,
                installationGeneration: actor.installationGeneration,
              },
              core.tenants,
            );
            return { ...raw, tenantShopId: bound.tenantShopId, installationGeneration: bound.installationGeneration };
          },
        })
      : undefined;

  const catalog = {
    async list(actor: AdminActor, input: CatalogListInput) {
      return filteredCatalogPage(
        `${actor.tenantShopId}:${actor.installationGeneration}`,
        input,
        async (cursor, limit) => {
          await active(actor);
          const result = await createCatalogReader(
            createCatalogTransport({ shop: actor.shop, accessToken: grant(actor).accessToken }),
          ).list({ search: input.query, after: cursor ?? undefined, first: limit });
          await active(actor);
          const summaries = await core.configs.summaries(
            actor.tenantShopId,
            result.products.map((product) => product.id.split('/').at(-1)!),
          );
          await active(actor);
          const byProduct = new Map(summaries.map((summary) => [summary.productId, summary]));
          return {
            products: result.products.map((product) =>
              productSummary(project(product), byProduct.get(product.id.split('/').at(-1)!)),
            ),
            nextCursor: result.nextCursor,
          };
        },
      );
    },
    async get(actor: AdminActor, productId: string) {
      await active(actor);
      const found = await createCatalogReader(
        createCatalogTransport({
          shop: actor.shop,
          accessToken: grant(actor).accessToken,
        }),
      ).get(productId);
      await active(actor);
      return found ? project(found) : null;
    },
    async identity(actor: AdminActor, productId: string) {
      await active(actor);
      const found = await createCatalogReader(
        createCatalogTransport({
          shop: actor.shop,
          accessToken: grant(actor).accessToken,
        }),
      ).productIdentity(productId);
      await active(actor);
      return found;
    },
    async shopCurrency(actor: AdminActor) {
      await active(actor);
      const currency = await createCatalogReader(
        createCatalogTransport({
          shop: actor.shop,
          accessToken: grant(actor).accessToken,
        }),
      ).shopCurrency();
      await active(actor);
      return currency;
    },
  };
  // #656 O3: this web instance's one private decoder, shared by media uploads, preview capture and the
  // publish read-ahead, which inspects only while it is free.
  const inspection = createInspectionGate((bytes) =>
    inspectArtworkPrivately(required(env, 'ARTWORK_WORKER_READY_SOCKET'), bytes),
  );
  const media =
    env.INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED === '1'
      ? createMerchantMediaService({
          appOrigin,
          store: core.merchantPreviews,
          storage: () =>
            loadArtworkStorageProfile(required(env, 'ARTWORK_STORAGE_PROFILE'), {
              endpoint: required(env, 'ARTWORK_R2_ENDPOINT'),
              bucket: required(env, 'ARTWORK_R2_BUCKET'),
              prefix: required(env, 'ARTWORK_R2_PREFIX'),
            }),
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
  function activation(actor: AdminActor) {
    const cached = activations.get(actor);
    if (cached) return cached;
    if (!appId || !/^[1-9][0-9]*$/.test(appId) || !actor.canEdit)
      throw new Error('Publication configuration unavailable');
    const credentials = {
      async acquire(input: { shopId: string; installationGeneration: string }) {
        if (input.shopId !== actor.tenantShopId || input.installationGeneration !== actor.installationGeneration)
          return { kind: 'inactive' as const };
        try {
          await active(actor);
        } catch {
          return { kind: 'inactive' as const };
        }
        const online = grant(actor);
        return {
          kind: 'usable' as const,
          shopDomain: actor.shop,
          accessToken: online.accessToken,
          accessExpiresAt: new Date(online.expiresAtMs),
        };
      },
    };
    const transport = createPublicationAdminHttpTransport({ credentials });
    // #656 O4: each Shopify request of the field reads and writes is counted in the publish request's call
    // summary; a write's own readback inside `set` is a field read.
    const adapter = createPublicationAdminAdapter({
      transport: {
        ...transport,
        execute: (request, beforeSend) =>
          publicationCall(request.operation === 'set' ? 'field-write' : 'field-read', () =>
            transport.execute(request, beforeSend),
          ),
      },
    });
    const remote = {
      ...adapter,
      set(target: Parameters<typeof adapter.set>[0], beforeSend?: () => boolean) {
        return adapter.set(target, () => publicationAuthorityFresh(actor) && (beforeSend?.() ?? true));
      },
    };
    const functions = createFunctionOwnershipReconciler({ transport });
    const coordinator = core.productionActivations.create({
      appId,
      appClientId: apiKey,
      remote,
      availability: createShopifyAvailabilityHoldV3Port({
        credentials,
        beforeWrite: () => publicationAuthorityFresh(actor),
        isCurrent: async (scope) => {
          if (
            scope.shopId !== actor.tenantShopId ||
            scope.installationGeneration !== actor.installationGeneration ||
            scope.appClientId !== apiKey ||
            scope.shopifyShopId !== actor.shopId
          )
            return false;
          try {
            await active(actor);
            return true;
          } catch {
            return false;
          }
        },
        fetchImpl: globalThis.fetch.bind(globalThis),
        timeCall: publicationCall,
      }),
      readiness:
        activationReadiness ??
        createBoundProductionActivationReadiness({
          releaseProfile: releaseProfile.name,
          scope: {
            shopId: actor.tenantShopId,
            installationGeneration: actor.installationGeneration,
            appClientId: apiKey,
          },
          ianaTimezone: merchantTimezones.get(actor) ?? null,
          records: core.trustedReleaseRecords,
          observeFunctions: async (scope, expected) => {
            await active(actor);
            const observed = await functions.read(
              { ...scope, appId, shopifyShopId: actor.shopId },
              expectedFunctionOwnership(apiKey, expected),
            );
            await active(actor);
            return observed;
          },
        }),
      maxObservationAgeMs: 30_000,
      beforeWrite: () => publicationAuthorityFresh(actor),
    });
    async function settled(identity: Parameters<typeof coordinator.advance>[0]) {
      await active(actor);
      if (identity.shopId !== actor.tenantShopId) throw new Error('Publication scope mismatch');
      const candidate = await coordinator.read(identity);
      const publication = await core.configs.getCurrentPublication(identity.shopId, identity.configId);
      const config = await core.configs.getConfig(identity.shopId, identity.configId);
      return (
        candidate?.state.kind === 'RESTORED' &&
        candidate.evidence !== null &&
        publication?.operationId === identity.operationId &&
        publication.status === 'activated' &&
        publication.phase === 'active' &&
        config?.effectiveOperationId === identity.operationId
      );
    }
    /** A settled publication needs no release; otherwise its record is read (collected if stale). */
    const releaseChecked = (identity: Parameters<typeof coordinator.advance>[0]) =>
      publicationStage(
        'release-check',
        async () => (await settled(identity)) || (await verifyPublicationRelease(actor)),
      );
    const coordinated = {
      ...coordinator,
      publications: {
        ...coordinator.publications,
        async advance(shopId: string, configId: string, operationId: string) {
          if (!(await releaseChecked({ shopId, configId, operationId })))
            throw new Error('Publication verification unavailable');
          return coordinator.publications.advance(shopId, configId, operationId);
        },
      },
      async advance(...[identity, options]: Parameters<typeof coordinator.advance>) {
        // Independent collection completes before PgActivationStore takes locks.
        // The coordinator still consumes passive evidence and checks each write.
        if (!(await releaseChecked(identity))) throw new Error('Publication verification unavailable');
        return coordinator.advance(identity, options);
      },
    };
    activations.set(actor, coordinated);
    return coordinated;
  }
  /** The Partner subscription read for one actor, then a decision per draft (#713: the editor read starts
   * the subscription read alongside its other reads). */
  async function readEligibility(
    actor: AdminActor,
  ): Promise<(draft: MerchantDraft, productId: string) => Promise<Eligibility>> {
    if (!partner || !policy || !appGid)
      return async () => ({ allowed: false, reason: 'Publication policy is not configured' });
    const configured = { partner, policy, appGid };
    await active(actor);
    const raw = await configured.partner.read({ appId: configured.appGid, shopId: actor.shopId });
    const bound = await bindProviderSubscription(
      raw,
      {
        appId: configured.appGid,
        shopId: actor.shopId,
        tenantShopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
      },
      core.tenants,
    );
    return async (draft, productId) => {
      const entitlement = projectEntitlement(bound, configured.policy.catalog, {
        appId: configured.appGid,
        shopId: actor.shopId,
        tenantShopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        now: entitlementClock(),
      });
      return publicationEligibility({
        entitlement,
        rules: configured.policy.features,
        draft,
        productId,
        freeProduct: () => core.preferences.readFreeProduct(actor.tenantShopId, actor.installationGeneration),
        hasPublished: () => core.configs.hasPublished(actor.tenantShopId),
      });
    };
  }
  // Enable only after native schema, scoped role, inspector and cleanup composition qualify.
  const publicationPreviews =
    env.INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED === '1'
      ? createMerchantPublicationPreviews({
          store: core.merchantPreviews,
          storage: () =>
            loadArtworkStorageProfile(required(env, 'ARTWORK_STORAGE_PROFILE'), {
              endpoint: required(env, 'ARTWORK_R2_ENDPOINT'),
              bucket: required(env, 'ARTWORK_R2_BUCKET'),
              prefix: required(env, 'ARTWORK_R2_PREFIX'),
            }),
          current: async (actor) => {
            await active(actor);
            grant(actor);
          },
          readProduct: async (actor, productId) => {
            await active(actor);
            const result = await createCatalogReader(
              createCatalogTransport({ shop: actor.shop, accessToken: grant(actor).accessToken }),
            ).get(productId);
            await active(actor);
            return result;
          },
          readUploadedImage: media
            ? (actor, productId, imageRevisionId) => media.readOriginal(actor, productId, imageRevisionId)
            : undefined,
          readImage: async (product, imageRevisionId, signal) =>
            (await createCatalogImageReader().read(product, imageRevisionId, signal))?.bytes ?? null,
          inspect: inspection.inspect,
          inspectAhead: inspection.inspectAhead,
        })
      : undefined;
  const service = createMerchantConfigService({
    core,
    catalog,
    capturePublicationPreviews: publicationPreviews?.capture,
    prefetchPublicationPreviews: publicationPreviews?.prefetch,
    eligibility: async (actor, draft: MerchantDraft, productId) => (await readEligibility(actor))(draft, productId),
    readEligibility,
    publication: (actor) => activation(actor).publications,
    activation,
    async prepareDraft(actor) {
      // The first staff draft write starts a new store's Function wait early (spec §6.2).
      await storeFunctions(actor, 'draft');
    },
    async preparePublication(actor) {
      // Existing ready installations still use the ordinary M4 admission gates.
      // A private startup allocation allows initial setup; no browser plan or
      // status GET can select or dispatch it. Tokens live only with this actor.
      // A store's first publish deploys its checkout Functions, which verification then observes.
      const functions = await publicationStage('functions-setup', () => storeFunctions(actor, 'publish'));
      if (functions.status === 'preparing') {
        // Fail open until ready (spec §6.2): nothing is published or signed until both Functions block.
        preparationStopped('FUNCTIONS_PREPARING');
        return {
          ready: false,
          code: 'STORE_PREPARING' as const,
          readyAt: functions.readyAt,
          reason: `Your store is getting ready for customization. Publish again after ${functions.readyAt}.`,
        };
      }
      if (functions.status === 'interrupted') {
        // Every step re-reads the store, so publishing again continues where this one stopped.
        preparationStopped('FUNCTIONS_INTERRUPTED');
        return {
          ready: false,
          code: 'STORE_SETUP_INTERRUPTED' as const,
          reason: 'Setting up your store was interrupted and nothing was published. Publish again.',
        };
      }
      if (functions.status !== 'ready') {
        preparationStopped('FUNCTIONS_SETUP');
        return { ready: false, reason: 'Publication setup is unavailable. Contact support.' };
      }
      if (!(await publicationStage('release-verification', () => verifyPublicationRelease(actor)))) {
        preparationStopped('RELEASE_VERIFICATION');
        return { ready: false, reason: 'Publication verification is unavailable. Contact support.' };
      }
      // The owner's armed plan applies to its own store; every other store uses automatic provisioning.
      const owner =
        signingOwner && signingOwnerConfiguration?.binding.tenantShopId === actor.tenantShopId ? signingOwner : null;
      if (!owner && !automaticSigning) return { ready: true, reason: null };
      await active(actor);
      grant(actor);
      const token = requestTokens.get(actor);
      const timezone = merchantTimezones.get(actor);
      const signing = !token
        ? null
        : owner
          ? ({ kind: 'owner', owner, token } as const)
          : automaticSigning && timezone
            ? ({ kind: 'automatic', automatic: automaticSigning, token, timezone } as const)
            : null;
      if (!signing) throw new Error('Publication authorization unavailable');
      // Provisioning re-uses the session token, which a publish may outlive (owner decision, 25 Nov 2026).
      const result = await publicationStage('signing', () => prepareSigningForPublication(actor, signing));
      await active(actor);
      return result;
    },
  });
  if (signingOwnerConfiguration && !appId) throw new Error('Signing configuration unavailable');
  const signingPorts = appId
    ? {
        releaseProfile: releaseProfile.name,
        app: signingApplication,
        core,
        identity: {
          verify: (token: string) => shopify.verify(token),
          readInstallation: (online: OnlineStaffGrant, budgetMs?: number) => shopify.readInstallation(online, budgetMs),
          // Signing setup exchanges through the same per-session single flight and publishes its grant,
          // so it neither overlaps another exchange nor strands requests on the token it revokes (#480).
          exchangeOnline: (token: string, verified: Parameters<typeof shopify.exchangeOnline>[1]) =>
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
        },
        runtimeIdentity: { appClientId: apiKey, appId: appId!, appOrigin },
        signer: signerClient,
        now: () => new Date(),
        bindProvider(
          online: OnlineStaffGrant,
          isCurrent: () => Promise<void>,
          tenant: { shopId: string; installationGeneration: string; appId: string; shopifyShopId: string },
        ) {
          const transport = createPublicationAdminHttpTransport({
            credentials: {
              async acquire(input) {
                if (input.shopId !== tenant.shopId || input.installationGeneration !== tenant.installationGeneration)
                  return { kind: 'inactive' as const };
                try {
                  await isCurrent();
                } catch {
                  return { kind: 'inactive' as const };
                }
                return {
                  kind: 'usable' as const,
                  shopDomain: online.shop,
                  accessToken: online.accessToken,
                  accessExpiresAt: new Date(online.expiresAtMs),
                };
              },
            },
          });
          const functions = createFunctionOwnershipReconciler({ transport });
          return {
            admin: createPublicationAdminAdapter({ transport }),
            observeFunctions: (input: typeof tenant, expected: signingApplication.ExpectedFunctionBuild) =>
              functions.read(input, expectedFunctionOwnership(apiKey, expected)),
          };
        },
      }
    : undefined;
  const signingOwner =
    signingOwnerConfiguration && signingPorts
      ? createSigningOwnerAction(signingOwnerConfiguration, signingPorts)
      : undefined;
  // Every other store gets its first, non-expiring key on its first publish.
  const automaticSigning =
    storeSetup && signingPorts
      ? createAutomaticSigningProvision(signingPorts, { onStopped: preparationStopped })
      : undefined;
  const services: AdminServices = {
    billing,
    async setupStatus(actor) {
      await active(actor);
      const hasPublishedProduct = await core.configs.hasPublished(actor.tenantShopId);
      await active(actor);
      return { hasPublishedProduct };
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
              return signingOwner.prepare(actor, token);
            },
            async start(actor: AdminActor, token: string) {
              await active(actor);
              grant(actor);
              return signingOwner.start(actor, token);
            },
            async status(actor: AdminActor) {
              await active(actor);
              grant(actor);
              return signingOwner.status(actor);
            },
          },
        }
      : {}),
    recordAuthenticationRejection(authStage) {
      authenticationLogger.info('admin_authentication', { authStage, correlationId: randomUUID() });
    },
    recordConfigRejection({ action, code }) {
      authenticationLogger.info('admin_config_rejected', { configAction: action, rejectionCode: code });
    },
    recordAdminFailure(adminFailure) {
      if (adminFailure.httpStatus !== undefined && adminFailure.httpStatus < 500)
        authenticationLogger.warn('admin_request_failed', { adminFailure });
      else authenticationLogger.error('admin_request_failed', { adminFailure });
    },
    recordPublicationTiming(publicationTiming) {
      authenticationLogger.info('publication_request_timing', { publicationTiming });
    },
    recordConfigTiming(configTiming) {
      authenticationLogger.info('config_request_timing', { configTiming });
    },
    async authenticate(request, options = {}) {
      const recovery = options.recoverFrom;
      const rejectedGrant = recovery && grants.get(recovery);
      if (recovery) {
        if (recovery.expiresAtMs <= Date.now()) return null;
        if (!rejectedGrant) throw new AdminRecoveryAuthorityError();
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
      const correlationId = requestCorrelationId(request);
      const adminRoute = adminRouteOf(request);
      const route = adminRoute ? { adminRoute } : {};
      // A background installation refresh (#913) logs its outcome under the request that started it.
      const diagnostic: AdminAuthenticationDiagnostic = (authStage, detail) => {
        const record = adminAuthenticationLogRecord(authStage, correlationId, detail);
        authenticationLogger[record.level]('admin_authentication', { ...record.details, ...route });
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
          async readInstallation(
            online,
            budgetMs = INSTALLATION_READ_BUDGET_MS,
            readOptions = {},
          ): Promise<AdminInstallation> {
            const readDeadline = Date.now() + budgetMs;
            // A background refresh (#913) reports one outcome stage itself; its inner success
            // stages would read as an inline installation read of the request that started it.
            const succeeded = readOptions.background ? () => {} : diagnostic;
            if (recovery) {
              // Recovery is evidence about the existing installation only. It cannot bootstrap,
              // reenroll webhooks or reconcile a provider installation the original read did not use.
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
                  error instanceof ManagedInstallationError
                    ? stages[error.kind]
                    : 'INSTALLATION_BOOTSTRAP_WRITE_FAILED',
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
          },
        },
        Date.now,
        diagnostic,
        authenticationCache,
      );
      const authenticated = await authenticator(request, options, rejectedGrant);
      const actor = authenticated?.actor ?? null;
      const online = authenticated?.grant;
      if (actor && online) {
        grants.set(actor, online);
        requestTokens.set(actor, request.headers.get('Authorization')!.slice(7));
        authenticatedRequests.set(actor, new Request(request.url, { headers: request.headers }));
        const merchantTimezone = authenticated.installation.ianaTimezone;
        if (merchantTimezone) merchantTimezones.set(actor, merchantTimezone);
        // Any verified staff member who can read the app may bootstrap (#800): the expiring offline token
        // carries the app's granted scopes, not this staff member's permissions. The durable reservation
        // keeps it idempotent: an existing credential or an exchange in flight never starts another one.
        if (!recovery && offlineBootstrap && actor.canRead) {
          const scope = await core.tenants.getActiveAuthorizationScope({
            shopId: actor.tenantShopId,
            installationGeneration: actor.installationGeneration,
          });
          if (!scope || scope.shopDomain !== actor.shop) throw new Error('Offline installation changed');
          const sessionToken = requestTokens.get(actor);
          if (!sessionToken) throw new Error('Offline session unavailable');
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
              if (
                shopDomain !== actor.shop ||
                identity.staffId !== actor.staffId ||
                identity.sessionId !== actor.sessionId
              )
                throw new Error('Offline identity changed');
              const pair = await shopify.exchangeOffline(sessionToken, identity);
              const observed = await shopify.readInstallation({ shop: shopDomain, accessToken: pair.accessToken });
              if (
                observed.shop !== actor.shop ||
                observed.shopId !== actor.shopId ||
                observed.installationId !== actor.installationId ||
                JSON.stringify(canonicalAdminAccessScopes(observed.grantedScopes)) !==
                  JSON.stringify(currentGrantScopes) ||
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
      }
      return actor;
    },
    async inspectReadiness(actor) {
      await active(actor);
      const online = grant(actor);
      if (!appId || !/^[1-9][0-9]*$/.test(appId)) throw new Error('Readiness configuration unavailable');
      const scope = {
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        appClientId: apiKey,
      };
      const tenant = { ...scope, appId, shopifyShopId: actor.shopId };
      const transport = createPublicationAdminHttpTransport({
        credentials: {
          acquire: async (input) => {
            if (input.shopId !== scope.shopId || input.installationGeneration !== scope.installationGeneration)
              return { kind: 'inactive' as const };
            await active(actor);
            return {
              kind: 'usable' as const,
              shopDomain: actor.shop,
              accessToken: online.accessToken,
              accessExpiresAt: new Date(online.expiresAtMs),
            };
          },
        },
      });
      const evidence = await core.trustedReleaseRecords.read({
        scope,
        expectedActiveAppVersionRef: releaseProfile.activeVersionRef,
        now: new Date(),
      });
      // Diagnostic only; not an Active-version/Wasm attestation or release
      // authority. With trusted evidence, its release record supplies the query
      // fingerprints (live Admin returns `inputQuery: null`, so they are then
      // not compared; the record itself is the gate). Without it, a legacy
      // observation applies: a null query reports missing/unknown, and the
      // reviewed fingerprints of this source matter only if Admin returns one.
      const functions = await createFunctionOwnershipReconciler({ transport }).read(
        tenant,
        evidence
          ? expectedFunctionOwnership(apiKey, evidence.expectedBuild)
          : {
              appKey: apiKey,
              transformInputQuerySha256: LEGACY_TRANSFORM_QUERY_SHA256,
              validationInputQuerySha256: LEGACY_VALIDATION_QUERY_SHA256,
            },
      );
      const publicConfig = await createPublicationAdminAdapter({ transport }).read({
        ...tenant,
        field: 'public_config',
      });
      const keysScope = await core.signingKeys.getActiveScope(scope.shopId, scope.installationGeneration);
      const keys = keysScope ? await core.signingKeys.list(keysScope) : [];
      const ianaTimezone = merchantTimezones.get(actor);
      if (!ianaTimezone) throw new Error('Trusted merchant calendar unavailable');
      const now = new Date();
      const merchantDay = localDay(now, ianaTimezone).ordinal;
      await active(actor);
      return {
        version: 'm5-admin-technical-readiness-v1',
        observedAt: now.toISOString(),
        shop: actor.shop,
        shopId: actor.shopId,
        tenantShopId: scope.shopId,
        installationGeneration: scope.installationGeneration,
        externalInstallationId: actor.installationId,
        canRead: actor.canRead,
        canEdit: actor.canEdit,
        ianaTimezone,
        merchantDay,
        functions,
        trustedRelease: evidence
          ? {
              recordId: evidence.record.recordId,
              activeAppVersionRef: evidence.record.activeAppVersionRef,
              expectedBuild: evidence.expectedBuild,
            }
          : null,
        signingKeyPresent: keys.some(
          (key) =>
            ['pending', 'active'].includes(key.state) &&
            key.wrappingKeyId !== null &&
            key.firstDay <= merchantDay &&
            key.lastDay >= merchantDay,
        ),
        publicConfigPresent: publicConfig !== null,
        commercialConfigured: partner !== null && policy !== null && appGid !== null,
      };
    },
    async shopTimeZone(actor) {
      await active(actor);
      grant(actor);
      const zone = merchantTimezones.get(actor);
      if (!zone) throw new Error('Trusted merchant calendar unavailable');
      return zone;
    },
    async orderNames(actor, orderIds) {
      await active(actor);
      if (
        !actor.canReadOrders ||
        actor.expiresAtMs <= Date.now() ||
        orderIds.length > 100 ||
        orderIds.some((id) => !/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(id))
      )
        throw new Error('Order access unavailable');
      const online = grant(actor);
      const result = await createOrderPresentationTransport({
        shop: actor.shop,
        accessToken: online.accessToken,
      }).read<{ nodes: ({ id: string; name: unknown } | null)[] }>({ ids: [...new Set(orderIds)] });
      await active(actor);
      grant(actor);
      if (actor.expiresAtMs <= Date.now() || !Array.isArray(result.nodes) || result.nodes.length > 100)
        throw new Error('Order access unavailable');
      const names: Record<string, string | null> = {};
      for (const node of result.nodes) {
        if (!node) continue;
        if (!orderIds.includes(node.id) || node.id in names) throw new Error('Order identity mismatch');
        names[node.id] =
          typeof node.name === 'string' && node.name.trim() && node.name.length <= 512 ? node.name : null;
      }
      return names;
    },
    async orderPresentation(actor, target) {
      await active(actor);
      if (!actor.canReadOrders || actor.expiresAtMs <= Date.now()) throw new Error('Order access unavailable');
      const online = grant(actor);
      const result = await readOrderPresentation(
        createOrderPresentationTransport({ shop: actor.shop, accessToken: online.accessToken }),
        target,
      );
      await active(actor);
      grant(actor);
      if (!actor.canReadOrders || actor.expiresAtMs <= Date.now()) throw new Error('Order access unavailable');
      return result;
    },
    catalog: { list: catalog.list, get: catalog.get, identity: catalog.identity },
    configs: {
      ...service,
      async chooseFreeProduct(actor, productId, expectedProductId) {
        if (!actor.canReadOrders || !actor.canEdit || !billing) return 'denied';
        const view = await billing(actor);
        if (
          !view.newActionsAllowed ||
          (view.plan?.name !== 'Insignia Free' && view.pendingPlan?.name !== 'Insignia Free')
        )
          return 'denied';
        const numeric = /^gid:\/\/shopify\/Product\/([1-9][0-9]{0,19})$/.exec(productId)?.[1];
        if (!numeric) return 'missing';
        return core.transactions.run(async (tx) => {
          const scope = await core.tenants.lockActiveAuthorizationScope(tx, {
            shopId: actor.tenantShopId,
            installationGeneration: actor.installationGeneration,
          });
          if (
            !scope ||
            scope.shopDomain !== actor.shop ||
            `gid://shopify/Shop/${scope.shopifyShopId}` !== actor.shopId ||
            actor.expiresAtMs <= Date.now()
          )
            return 'denied';
          const config = await core.configs.getByProductForUpdate(tx, actor.tenantShopId, numeric);
          if (!config) return 'missing';
          const current = await core.preferences.readFreeProduct(actor.tenantShopId, actor.installationGeneration, tx);
          if (current === numeric) return 'selected';
          if (current !== expectedProductId) return 'conflict';
          await core.preferences.chooseFreeProduct(tx, actor.tenantShopId, actor.installationGeneration, numeric);
          return 'selected';
        });
      },
      async publish(actor, productId, data) {
        const end = releaseCollector && publishReleaseRefresh ? publicationRelease.begin(actor) : () => {};
        try {
          return await service.publish(actor, productId, data);
        } finally {
          end();
        }
      },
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
  return services;
}
