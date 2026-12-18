import {
  type AcceptedQuoteResult,
  type ArtworkScope,
  BuyerRejectedError,
  bindProviderSubscription,
  createArtworkUsabilityPort,
  type EntitlementPolicyConfig,
  type FunctionArtifactReadinessPorts,
  type KeyScope,
  projectEntitlement,
  type QuoteAuthorityPorts,
  type QuoteRenewalStore,
} from '@insignia/application';
import { currencyExponent, DOMAIN_V3, decodeHeaderV3 } from '@insignia/cart-authorization';
import type { DurableCore } from '@insignia/database';
import { parseMinor } from '@insignia/domain';
import {
  type ActiveSubscriptionSnapshot,
  type AdminCredentialSource,
  CatalogReadError,
  createAppProxyVerifier,
  createCatalogReader,
  createCatalogTransport,
  createPublicationAdminHttpTransport,
  createShopifyAdminGraphqlReadTransport,
  createStorefrontAccessToken,
  deleteStorefrontAccessToken,
  listStorefrontAccessTokens,
  probeStorefrontProducts,
  readVariantAvailability as readAvailability,
  readMarketVariantAvailability,
  readPrimaryMarketContext,
  resolveRuntimeReleaseProfile,
  resolveVariantContext,
} from '@insignia/shopify';
import { loadArtworkStorageProfile } from '@insignia/storage';
import { createArtworkGuestAuthority } from '../artwork/guest.ts';
import { createFrozenPreviewReader } from '../merchant-preview/read.ts';
import { webObservability } from '../observability.ts';
import { createProductionQuoteReadiness } from '../production-readiness.ts';
import { createQuoteAuthorityPorts } from '../quote-composition.ts';
import type { SignerClient } from '../signer-client.ts';
import { noteMarket, proposalStage } from './diagnostics.ts';
import {
  assertStagingEurWindow,
  createLeanPrimaryMarketAdmission,
  parseEurQualification,
  STAGING_5_EUR_RELEASE,
} from './lean-primary-market.ts';
import { createMarketAvailability, type MarketRequestBudget } from './market-availability.ts';
import { createBuyerServices } from './service.ts';
import { assertOutsideSigningFence, fenceGuarded, fenceGuardedFetch, runSigningFence } from './signing-fence.ts';
import { createVisitorKey } from './visitor-address.ts';

type Scope = { shopId: string; installationGeneration: string };
type BuyerVariantAvailability = Scope & {
  productId: string;
  observedAt: string;
  freshUntil: string;
  variants: readonly { id: string; available: boolean }[];
};
export type ProductionBuyerInputs = {
  core: DurableCore;
  env: NodeJS.ProcessEnv;
  /** The separate signer process; web holds no wrapping key and reads no private envelope. */
  signer: SignerClient;
  entitlementPolicy: EntitlementPolicyConfig;
  /** Server-owned alternative for qualified deployments; default reads the current primary Market. */
  leanContext?: QuoteAuthorityPorts['leanContext'];
  credentials: AdminCredentialSource;
  /** SELECT-only credentials for final pre-signing checks; no claim or refresh fallback. */
  passiveCredentials?: AdminCredentialSource;
  readSubscription(target: { appId: string; shopId: string }): Promise<ActiveSubscriptionSnapshot>;
  /** Background release-evidence refresh while buyers are active; never request-path authority. */
  releaseRefresh?(scope: Scope, activeUntil: Date): void;
  artifactPorts: FunctionArtifactReadinessPorts;
  /** Only the app key: expected Function queries come from the trusted release record. */
  expectedFunctions: { appKey: string };
  maxObservationAgeMs: number;
  /** Current provider inventory eligibility, not a guessed boolean from product status or variant existence. */
  readVariantAvailability?(
    target: Scope & { productId: string; variantIds: readonly string[] },
  ): Promise<BuyerVariantAvailability>;
  /** #962: availability in the buyer's country, or null to keep the shop-wide `readVariantAvailability` check.
   * A definite Market refusal may omit unknown variants. The default uses the installation's Storefront token. */
  readMarketAvailability?(
    target: Scope & { productId: string; variantIds: readonly string[]; country: string },
    access: { shopDomain: string; credentials: AdminCredentialSource; requestBudget?: MarketRequestBudget },
  ): Promise<BuyerVariantAvailability | null>;
  clock?: () => Date;
  fetchImpl?: typeof fetch;
};

/** Composition only: actual offline credentials, wrapping keys, commercial policy and trusted evidence
 * must be supplied by the server bootstrap. Missing authority never becomes a diagnostic success. */
export function createProductionBuyerServices(input: ProductionBuyerInputs) {
  const required = (key: string) => {
    const value = input.env?.[key];
    if (!value) throw new Error('Buyer production configuration incomplete');
    return value;
  };
  const apiKey = required('SHOPIFY_CLIENT_ID'),
    secret = required('SHOPIFY_CLIENT_SECRET');
  const appOrigin = new URL(required('APP_URL'));
  const appId = required('INSIGNIA_SHOPIFY_APP_ID');
  if (
    appOrigin.protocol !== 'https:' ||
    appOrigin.username ||
    appOrigin.password ||
    !/^[1-9][0-9]*$/.test(appId) ||
    !input.core ||
    typeof input.signer?.authorizationSigner !== 'function' ||
    !input.entitlementPolicy?.policyVersion ||
    !Array.isArray(input.entitlementPolicy.plans) ||
    typeof input.credentials?.acquire !== 'function' ||
    typeof input.readSubscription !== 'function' ||
    typeof input.artifactPorts?.expectedBuild?.read !== 'function' ||
    typeof input.artifactPorts?.trustedEvidence?.read !== 'function' ||
    input.expectedFunctions?.appKey !== apiKey ||
    (input.readVariantAvailability !== undefined && typeof input.readVariantAvailability !== 'function') ||
    (input.readMarketAvailability !== undefined && typeof input.readMarketAvailability !== 'function') ||
    !Number.isSafeInteger(input.maxObservationAgeMs) ||
    input.maxObservationAgeMs < 1 ||
    input.maxObservationAgeMs > 300000
  )
    throw new Error('Buyer production configuration incomplete');
  const clock = input.clock ?? (() => new Date());
  const release = resolveRuntimeReleaseProfile(input.env.INSIGNIA_RELEASE_PROFILE);
  const staging5 = release.name === STAGING_5_EUR_RELEASE.name;
  let configuredEur: ReturnType<typeof parseEurQualification>;
  try {
    configuredEur = parseEurQualification(input.env.INSIGNIA_EUR_NL_QUALIFICATION);
  } catch (error) {
    // The provisional switch must fail closed for EUR while the restarted buyer serves USD and ordinary replay.
    if (!staging5) throw error;
    configuredEur = null;
  }
  const stagingQualification = configuredEur?.activeVersionRef === STAGING_5_EUR_RELEASE.activeVersionRef;
  const matchingStagingApp =
    staging5 &&
    appId === release.app.appId &&
    apiKey === release.app.appClientId &&
    appOrigin.origin === release.app.appOrigin;
  const eurQualification =
    (staging5 || stagingQualification) && !(matchingStagingApp && stagingQualification) ? null : configuredEur;
  const stagingEurV1 = staging5 && eurQualification?.version !== 'eur-qualification-v2';
  function assertIssuanceWindow(currency: string, marketId: string) {
    if (stagingEurV1 && currency === 'EUR') assertStagingEurWindow(eurQualification, +clock(), marketId);
  }
  async function signForPersistence<T extends AcceptedQuoteResult>(commit: () => Promise<T>): Promise<T> {
    const result = await runSigningFence(commit);
    if (!stagingEurV1 || result.quote.presentmentCurrency !== 'EUR') return result;
    const { marketId } = result.quote;
    assertStagingEurWindow(eurQualification, +clock(), marketId);
    return {
      ...result,
      persistenceDeadline: {
        expiresAt: new Date(eurQualification.expiresAt),
        assertOpen() {
          assertStagingEurWindow(eurQualification, +clock(), marketId);
        },
      },
    };
  }
  // Every Shopify Admin/Storefront request; none may leave while a signing fence holds the shop lock.
  const fetchImpl = fenceGuardedFetch((target, options) =>
    (input.fetchImpl ?? fetch)(target, { ...options, redirect: 'error' }),
  );
  const guest = createArtworkGuestAuthority({
    core: input.core,
    secret,
    clock: () => +clock(),
    sessionDurationMs: 7 * 86400000,
    verifyProxy: createAppProxyVerifier({
      apiKey,
      apiSecret: secret,
      hostName: appOrigin.host,
      pathPrefix: required('ARTWORK_PROXY_PATH_PREFIX'),
    }),
  });

  async function active(scope: Scope) {
    const current = await input.core.tenants.getActiveAuthorizationScope({
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
    });
    if (
      !current ||
      current.shopId !== scope.shopId ||
      current.installationGeneration !== scope.installationGeneration ||
      !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(current.shopDomain) ||
      !/^[1-9][0-9]*$/.test(current.shopifyShopId)
    )
      throw new Error('Buyer installation authority unavailable');
    return current;
  }
  /** One source per request: the first usable credential is reused while it has 30 s of validity,
   * instead of re-acquiring and re-fencing the installation for every Admin read. */
  function credentials(scope: Scope, passive: () => boolean = () => false): AdminCredentialSource {
    type Acquired = Awaited<ReturnType<AdminCredentialSource['acquire']>>;
    const reused = new Map<boolean, Promise<Acquired>>();
    async function acquire(role: boolean): Promise<Acquired> {
      const before = await active(scope);
      const source = role ? input.passiveCredentials : input.credentials;
      if (!source) return { kind: 'temporarily_unavailable' };
      const credential = await source.acquire({
        shopId: scope.shopId,
        installationGeneration: scope.installationGeneration,
      });
      if (credential.kind !== 'usable') return credential;
      const after = await active(scope);
      if (
        after.authorizationGeneration !== before.authorizationGeneration ||
        after.authorizationEpoch !== before.authorizationEpoch ||
        credential.shopDomain !== after.shopDomain ||
        !credential.accessToken ||
        !(credential.accessExpiresAt instanceof Date) ||
        !Number.isFinite(+credential.accessExpiresAt) ||
        +credential.accessExpiresAt <= +clock() + 30000
      )
        return { kind: 'inactive' };
      return credential;
    }
    return {
      async acquire(target) {
        // Credentials only serve provider requests, which happen before the signing fence (#390).
        assertOutsideSigningFence('Provider credential read');
        if (target.shopId !== scope.shopId || target.installationGeneration !== scope.installationGeneration)
          return { kind: 'inactive' };
        const role = passive();
        const pending = reused.get(role);
        if (pending) {
          const credential = await pending.catch(() => null);
          if (credential?.kind === 'usable' && +credential.accessExpiresAt > +clock() + 30000) return credential;
        }
        const next = acquire(role);
        reused.set(role, next);
        const credential = await next.catch((error: unknown) => {
          if (reused.get(role) === next) reused.delete(role);
          throw error;
        });
        if (credential.kind !== 'usable' && reused.get(role) === next) reused.delete(role);
        return credential;
      },
    };
  }
  async function selection(scope: Scope) {
    const current = await active(scope);
    const keyScope: KeyScope = {
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
      authorizationGeneration: current.authorizationGeneration,
      authorizationEpoch: current.authorizationEpoch,
    };
    const candidates = (await input.core.signingKeys.list(keyScope)).filter((key) => key.state === 'active');
    const selected = candidates[0];
    if (!selected || candidates.length !== 1) throw new Error('Buyer active signing key selection unavailable');
    if (
      selected.shopId !== keyScope.shopId ||
      selected.installationGeneration !== keyScope.installationGeneration ||
      selected.authorizationGeneration !== keyScope.authorizationGeneration ||
      selected.keyId !== selected.id ||
      !Number.isInteger(selected.id) ||
      selected.id < 1 ||
      selected.id > 65535
    )
      throw new Error('Buyer signing key identity mismatch');
    return { keyScope, selected };
  }
  function marketAdmission(
    scope: Scope,
    credentialSource: AdminCredentialSource,
  ): NonNullable<QuoteAuthorityPorts['leanContext']> {
    const admission = createLeanPrimaryMarketAdmission({
      scope,
      active: () => active(scope),
      observe: (current) =>
        readPrimaryMarketContext(
          { ...scope, shopifyShopId: current.shopifyShopId },
          { credentials: credentialSource, fetchImpl, now: clock },
        ),
      clock,
      eurQualification,
      expectedRelease: release,
    });
    const alternate = input.leanContext;
    if (!alternate) return admission;
    return {
      assertSupported: (target) =>
        (target.currency === 'EUR' && (staging5 || stagingQualification) ? admission : alternate).assertSupported(
          target,
        ),
    };
  }
  function ports(scope: ArtworkScope): QuoteAuthorityPorts & { renewalStore: QuoteRenewalStore } {
    if (scope.kind !== 'guest' || !scope.ownerHash || !/^[a-f0-9]{64}$/.test(scope.ownerHash))
      throw new Error('Buyer resource ownership unavailable');
    const artwork = createArtworkUsabilityPort(input.core.artwork, clock, scope);
    const credentialSource = credentials(scope);
    const leanContext = marketAdmission(scope, credentialSource);
    let composed: QuoteAuthorityPorts | undefined, pending: Promise<QuoteAuthorityPorts> | undefined;
    const compose = () =>
      (pending ??= proposalStage('native-configuration', async () => {
        const { keyScope, selected } = await selection(scope);
        // The signer process checks the header, the active key and its window, and signs; web only
        // re-confirms its own selection right before the request.
        const signer = input.signer.authorizationSigner(keyScope, async (statement) => {
          if (
            statement.keyId !== selected.id ||
            statement.generationHex !== keyScope.authorizationGeneration.replaceAll('-', '') ||
            statement.epoch !== keyScope.authorizationEpoch
          )
            throw new Error('Buyer signing statement identity mismatch');
          const current = await selection(scope);
          if (
            current.selected.id !== selected.id ||
            current.keyScope.authorizationGeneration !== keyScope.authorizationGeneration ||
            current.keyScope.authorizationEpoch !== keyScope.authorizationEpoch
          )
            throw new Error('Buyer signing key changed');
          if (stagingEurV1) {
            // Key selection can cross the deadline while the shop lock is held.
            const { currency, marketId } = decodeHeaderV3(statement.message.subarray(DOMAIN_V3.length));
            assertIssuanceWindow(currency, marketId);
          }
        });
        const readiness = createProductionQuoteReadiness({
          core: input.core,
          selectedKeyId: selected.id,
          appId,
          expectedFunctions: input.expectedFunctions,
          transport: createPublicationAdminHttpTransport({ credentials: credentialSource, fetchImpl }),
          maxObservationAgeMs: input.maxObservationAgeMs,
          stage: proposalStage,
          // Release evidence is observed before the fence; at signing only its freshness is applied.
          artifactPorts: {
            expectedBuild: {
              read: async (target) => {
                assertOutsideSigningFence('Release evidence read');
                return input.artifactPorts.expectedBuild.read(target);
              },
            },
            trustedEvidence: {
              read: async (target) => {
                assertOutsideSigningFence('Release evidence read');
                return input.artifactPorts.trustedEvidence.read(target);
              },
            },
          },
          clock,
        });
        composed = createQuoteAuthorityPorts({
          core: input.core,
          appId: `gid://shopify/App/${appId}`,
          entitlementPolicy: input.entitlementPolicy,
          leanContext,
          // Before the shared subscription cache, not only beneath it in the Partner fetch (#390).
          readSubscription: fenceGuarded('Subscription read', (target) => input.readSubscription(target)),
          credentials: credentialSource,
          catalogTransport: createShopifyAdminGraphqlReadTransport({
            credentials: credentialSource,
            fetchImpl,
            now: clock,
          }),
          artwork,
          signing: { keyId: selected.id, signer },
          readiness,
          clock,
          fetchImpl,
        });
        return composed;
      }));
    return {
      clock,
      leanContext: {
        assertSupported: (target) => proposalStage('primary-context', () => leanContext.assertSupported(target)),
      },
      ids: {
        quoteId: () => {
          if (!composed) throw new Error('Buyer quote preparation incomplete');
          return composed.ids.quoteId();
        },
      },
      tenant: {
        getActive: async (shopId, generation) => {
          if (shopId !== scope.shopId || generation !== scope.installationGeneration) return null;
          return proposalStage('tenant', async () => (await compose()).tenant.getActive(shopId, generation));
        },
      },
      shop: {
        getContext: async (tenant) => proposalStage('shop', async () => (await compose()).shop.getContext(tenant)),
      },
      entitlement: {
        getFresh: async (tenant) =>
          proposalStage('entitlement', async () => (await compose()).entitlement.getFresh(tenant)),
      },
      publication: {
        getEffective: async (shopId, productId) =>
          proposalStage('revision', async () => (await compose()).publication.getEffective(shopId, productId)),
      },
      artwork: { ...artwork, readUsability: (target) => proposalStage('artwork', () => artwork.readUsability(target)) },
      catalog: {
        resolveVariantContext: async (target) =>
          proposalStage('variant', async () => (await compose()).catalog.resolveVariantContext(target)),
      },
      currency: { exponent: (code) => currencyExponent(code) ?? null },
      readiness: {
        observe: async (target) => {
          const ports = await compose();
          const observe = ports.readiness.observe;
          if (!observe) throw new Error('Buyer acceptance readiness unavailable');
          return proposalStage('release-observe', () => observe(target));
        },
        assertReady: async (target) =>
          proposalStage('current-readiness', async () => (await compose()).readiness.assertReady(target)),
      },
      authorization: {
        admit: (target) => {
          if (!composed) throw new Error('Buyer quote preparation incomplete');
          composed.authorization.admit(target);
        },
        async issue(target) {
          const authorization = await (await compose()).authorization.issue(target);
          // A late signer response must not be persisted or returned as a new authorization.
          assertIssuanceWindow(target.quote.presentmentCurrency, target.quote.marketId);
          return authorization;
        },
      },
      store: {
        resolveBuyerAcceptance: (target) => input.core.acceptedQuotes.resolveBuyerAcceptance(target),
        findCompleted: async (target) => (await compose()).store.findCompleted(target),
        async accept(target, commit) {
          const ports = await compose();
          // Provider, credential and release reads completed before this fence. Inside it only stored
          // facts (on the fence connection) and the signer run; provider IO is refused (#390).
          return proposalStage('persistence', () => ports.store.accept(target, () => signForPersistence(commit)));
        },
      },
      // Renewal, like acceptance, re-prices and observes readiness before its fence (#386); its signing
      // callback runs in the same signing-fence context, so no provider request, credential acquisition
      // or release read can start under the shop lock.
      renewalStore: {
        getOwned: (target) => input.core.renewalQuotes.getOwned(target),
        findCompleted: (target) => input.core.renewalQuotes.findCompleted(target),
        renew: (target, commit) =>
          proposalStage('persistence', () => input.core.renewalQuotes.renew(target, () => signForPersistence(commit))),
      },
    };
  }

  const market = createMarketAvailability({
    store: {
      read: (scope) => input.core.credentials.readStorefrontToken(scope),
      replace: (scope, value) => input.core.credentials.replaceStorefrontToken({ ...scope, ...value }),
      claim: (scope, value) => input.core.credentials.claimStorefrontCreation({ ...scope, ...value }),
    },
    read: (target, storefront, signal) =>
      readMarketVariantAvailability(target, { storefront, fetchImpl, clock, signal }),
    clock,
    note: noteMarket,
    probe: (storefront) => probeStorefrontProducts(storefront, { fetchImpl }),
  });
  const readMarketAvailability: NonNullable<ProductionBuyerInputs['readMarketAvailability']> =
    input.readMarketAvailability ??
    ((target, access) =>
      market.observe({
        target,
        shopDomain: access.shopDomain,
        ...(access.requestBudget && { requestBudget: access.requestBudget }),
        admin: {
          list: () => listStorefrontAccessTokens(target, { credentials: access.credentials, fetchImpl, clock }),
          create: () => createStorefrontAccessToken(target, { credentials: access.credentials, fetchImpl, clock }),
          remove: (id) =>
            deleteStorefrontAccessToken(target, id, { credentials: access.credentials, fetchImpl, clock }),
        },
      }));

  /** Shop-wide Admin availability, or with a buyer country the Market answer when Shopify gives one (#962).
   * Either answer passes the same identity and freshness checks. */
  async function inventoryFor(
    target: Scope & { productId: string; variantIds: readonly string[] },
    credentialSource: AdminCredentialSource,
    buyerMarket?: { country: string; shopDomain: string; requestBudget?: MarketRequestBudget },
  ) {
    const scope = target;
    const marketInventory =
      buyerMarket && /^[A-Z]{2}$/.test(buyerMarket.country)
        ? await readMarketAvailability(
            { ...target, country: buyerMarket.country },
            {
              shopDomain: buyerMarket.shopDomain,
              credentials: credentialSource,
              ...(buyerMarket.requestBudget && { requestBudget: buyerMarket.requestBudget }),
            },
          )
        : null;
    const inventory =
      marketInventory ??
      (input.readVariantAvailability
        ? await input.readVariantAvailability(target)
        : await readAvailability(target, {
            credentials: credentialSource,
            fetchImpl,
            clock,
          }));
    if (!inventory) throw new Error('Buyer inventory authority unavailable');
    const now = +clock(),
      observed = Date.parse(inventory.observedAt),
      until = Date.parse(inventory.freshUntil);
    if (
      inventory.shopId !== scope.shopId ||
      inventory.installationGeneration !== scope.installationGeneration ||
      inventory.productId !== target.productId ||
      !Number.isFinite(observed) ||
      !Number.isFinite(until) ||
      observed > now ||
      now >= until ||
      until <= observed ||
      until - observed > 300000 ||
      !Array.isArray(inventory.variants) ||
      new Set(inventory.variants.map((variant) => variant.id)).size !== inventory.variants.length ||
      inventory.variants.some(
        (variant) => typeof variant.available !== 'boolean' || !target.variantIds.includes(variant.id),
      ) ||
      (inventory.variants.length !== target.variantIds.length &&
        !(marketInventory && inventory.variants.some((variant) => variant.available === false)))
    )
      throw new Error('Buyer inventory authority unavailable');
    return inventory;
  }

  // Visitor windows are kept for at most one hour; an unref'ed sweep removes expired ones.
  const purgeVisitors = setInterval(() => {
    void input.core.buyers.purgeVisitorAdmission(clock()).catch(() => {});
  }, 60_000);
  purgeVisitors.unref();
  return createBuyerServices({
    core: input.core,
    guest,
    ports,
    releaseRefresh: input.releaseRefresh,
    recordEligibilityFailure: (failure) =>
      webObservability.logger.warn('buyer_eligibility_products_failed', { eligibilityFailure: failure }),
    ...(input.entitlementPolicy.plans.some((plan) => plan.planHandle === 'insignia-pro') && {
      async presentationAccess(scope) {
        const current = await active(scope);
        const identity = {
          appId: `gid://shopify/App/${appId}`,
          shopId: `gid://shopify/Shop/${current.shopifyShopId}`,
          tenantShopId: scope.shopId,
          installationGeneration: scope.installationGeneration,
        };
        const raw = await input.readSubscription({ appId: identity.appId, shopId: identity.shopId });
        const bound = await bindProviderSubscription(raw, identity, input.core.tenants);
        const access = projectEntitlement(bound, input.entitlementPolicy, { ...identity, now: clock() });
        const selected = access.features.includes('m5.one-product')
          ? await input.core.preferences.readFreeProduct(scope.shopId, scope.installationGeneration)
          : scope.productId;
        return {
          allowed: access.qualifyingUsageDisposition === 'NOT_METERED' && selected === scope.productId,
          allowsDeferredArtwork: access.features.includes('m5.logo-later'),
        };
      },
    }),
    visitorKey: createVisitorKey(secret),
    clock,
    previewImages:
      input.env.INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED === '1'
        ? createFrozenPreviewReader({
            store: input.core.merchantPreviews,
            clock,
            storage: {
              async presignRead(target) {
                const storage = await loadArtworkStorageProfile(required('ARTWORK_STORAGE_PROFILE'), {
                  endpoint: required('ARTWORK_R2_ENDPOINT'),
                  bucket: required('ARTWORK_R2_BUCKET'),
                  prefix: required('ARTWORK_R2_PREFIX'),
                });
                return storage.presignRead(target);
              },
            },
          })
        : undefined,
    async checkConfigMarket(scope, { country, marketId, currency }) {
      const current = await active(scope);
      await marketAdmission(scope, credentials(scope)).assertSupported({
        tenant: { ...current, shopifyShopGid: `gid://shopify/Shop/${current.shopifyShopId}` },
        country,
        marketId,
        currency,
        shopCurrency: currency,
      });
    },
    async availability(scope, productId, variantIds, phase, context) {
      if (
        !/^[1-9][0-9]{0,19}$/.test(productId) ||
        variantIds.length < 1 ||
        variantIds.length > 32 ||
        new Set(variantIds).size !== variantIds.length ||
        variantIds.some((id) => !/^[1-9][0-9]{0,19}$/.test(id))
      )
        throw new Error('Buyer availability selection invalid');
      const credentialSource = credentials(scope, () => phase === 'final');
      const source = await credentialSource.acquire(scope);
      if (source.kind !== 'usable')
        throw new CatalogReadError('credential_unavailable', 'Buyer catalog credential unavailable');
      const gid = `gid://shopify/Product/${productId}`;
      const product = await createCatalogReader(
        createCatalogTransport({ shop: source.shopDomain, accessToken: source.accessToken, fetchImpl }),
      ).availabilityProduct(gid);
      const selected = variantIds.map((id) => `gid://shopify/ProductVariant/${id}`);
      if (!product || product.status !== 'ACTIVE')
        throw new BuyerRejectedError('PRODUCT_UNAVAILABLE', 'Buyer catalog product unavailable');
      // Match the full-catalog caller's missing-membership classification, without inventory IO.
      if (selected.some((id) => !product.variantIds.includes(id))) return { variants: [] };
      const inventory = await inventoryFor(
        {
          shopId: scope.shopId,
          installationGeneration: scope.installationGeneration,
          productId: gid,
          variantIds: selected,
        },
        credentialSource,
        context && {
          country: context.country,
          shopDomain: source.shopDomain,
          ...(context.marketBudget && { requestBudget: context.marketBudget }),
        },
      );
      await active(scope);
      return {
        variants: inventory.variants.map((variant) => ({
          id: variant.id.slice('gid://shopify/ProductVariant/'.length),
          available: variant.available,
        })),
      };
    },
    async catalog(scope, productId, phase, context) {
      const credentialSource = credentials(scope, () => phase === 'final');
      const source = await credentialSource.acquire(scope);
      if (source.kind !== 'usable')
        throw new CatalogReadError('credential_unavailable', 'Buyer catalog credential unavailable');
      const catalog = createCatalogReader(
        createCatalogTransport({ shop: source.shopDomain, accessToken: source.accessToken, fetchImpl }),
      );
      const gid = `gid://shopify/Product/${productId}`;
      const product = await catalog.get(gid);
      if (!product || product.status !== 'ACTIVE')
        throw new BuyerRejectedError('PRODUCT_UNAVAILABLE', 'Buyer catalog product unavailable');
      if (product.id !== gid || product.variantsTruncated || product.variants.length > 250)
        throw new Error('Buyer catalog product unavailable');
      const target = {
        shopId: scope.shopId,
        installationGeneration: scope.installationGeneration,
        productId: gid,
        variantIds: product.variants.map((variant) => variant.id),
      };
      // Inventory and contextual prices are independent reads; both settle before reporting.
      const contextualPrices = async () => {
        if (!context) return [];
        const transport = createShopifyAdminGraphqlReadTransport({
          credentials: credentialSource,
          fetchImpl,
          now: clock,
        });
        const batches: string[][] = [];
        for (let offset = 0; offset < product.variants.length; offset += 100)
          batches.push(product.variants.slice(offset, offset + 100).map((variant) => variant.id));
        const results = await Promise.all(
          batches.map((variantIds) =>
            resolveVariantContext({ ...scope, productId: gid, variantIds, context }, { transport, now: clock }),
          ),
        );
        return results.flat();
      };
      const [inventoryResult, pricesResult] = await Promise.allSettled([
        inventoryFor(target, credentialSource),
        contextualPrices(),
      ]);
      if (inventoryResult.status === 'rejected') throw inventoryResult.reason;
      if (pricesResult.status === 'rejected') throw pricesResult.reason;
      const inventory = inventoryResult.value;
      await active(scope);
      const imageUrls: Record<string, string> = {};
      if (product.image) {
        imageUrls[`product_${productId}`] = product.image.url;
        imageUrls[`product_${gid}`] = product.image.url;
      }
      const availability = new Map(inventory.variants.map((variant) => [variant.id, variant.available]));
      const prices = new Map<string, { minor: string; currency: string }>();
      if (context) {
        for (const snapshot of pricesResult.value)
          prices.set(snapshot.variantId, {
            minor: parseMinor(snapshot.amount, 2).toString(),
            currency: snapshot.currencyCode,
          });
        if (new Set([...prices.values()].map((price) => price.currency)).size !== 1)
          throw new Error('Mixed variant currency');
      }
      return {
        title: product.title,
        ...(context ? { currency: [...prices.values()][0]?.currency } : {}),
        variants: product.variants.map((variant) => {
          const id = variant.id.slice('gid://shopify/ProductVariant/'.length);
          const image = variant.image ?? product.image;
          if (image) imageUrls[`variant_${id}`] = image.url;
          if (variant.image) {
            imageUrls[variant.id] = variant.image.url;
            imageUrls[id] = variant.image.url;
          }
          return {
            id,
            label: variant.title,
            available: availability.get(variant.id) === true,
            selectedOptions: variant.selectedOptions,
            ...(context ? { baseUnitMinor: prices.get(variant.id)?.minor } : {}),
          };
        }),
        imageUrls,
      };
    },
  });
}
