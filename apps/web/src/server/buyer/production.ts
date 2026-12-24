import {
  type ArtworkScope,
  BuyerRejectedError,
  bindProviderSubscription,
  CREDENTIAL_MARGIN_MS,
  type CurrencyConversion,
  createArtworkUsabilityPort,
  type EntitlementPolicyConfig,
  type FunctionArtifactReadinessPorts,
  type KeyScope,
  planIncludedProducts,
  projectEntitlement,
  type QuoteAuthorityPorts,
  type QuoteRenewalStore,
} from '@insignia/application';
import { currencyExponent } from '@insignia/cart-authorization';
import type { DurableCore } from '@insignia/database';
import { parseShopifyMinor } from '@insignia/domain';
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
  type RuntimeReleaseProfile,
  readVariantAvailability as readAvailability,
  readMarketVariantAvailability,
  resolveStoreConversions,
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
import { createMarketAvailability, type MarketRequestBudget } from './market-availability.ts';
import { createBuyerServices } from './service.ts';
import { createShortMemo } from './short-memo.ts';
import { assertOutsideSigningFence, fenceGuarded, fenceGuardedFetch, runSigningFence } from './signing-fence.ts';
import { LAST_GOOD_ANSWER_MS, type SubscriptionTarget } from './subscription-cache.ts';
import { createVisitorKey } from './visitor-address.ts';

type Scope = { shopId: string; installationGeneration: string };
/** How long the conversions other products of a store show in one country are reused, and for how many countries. */
const STORE_CONVERSIONS_MS = 60_000;
const MAX_STORE_CONVERSIONS = 1024;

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
  credentials: AdminCredentialSource;
  readSubscription(target: SubscriptionTarget): Promise<ActiveSubscriptionSnapshot>;
  /** Background release-evidence refresh while buyers are active; never request-path authority. */
  releaseRefresh?(scope: Scope, activeUntil: Date): void;
  artifactPorts: FunctionArtifactReadinessPorts;
  /** Only the app key: expected Function queries come from the trusted release record. */
  expectedFunctions: { appKey: string };
  maxObservationAgeMs: number;
  /** The active release profile's `maxLineFlags`. */
  maxLineFlags: RuntimeReleaseProfile['maxLineFlags'];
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
  function credentials(scope: Scope): AdminCredentialSource {
    type Acquired = Awaited<ReturnType<AdminCredentialSource['acquire']>>;
    let reused: Promise<Acquired> | undefined;
    async function acquire(): Promise<Acquired> {
      const before = await active(scope);
      const credential = await input.credentials.acquire({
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
        +credential.accessExpiresAt <= +clock() + CREDENTIAL_MARGIN_MS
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
        if (reused) {
          const credential = await reused.catch(() => null);
          if (credential?.kind === 'usable' && +credential.accessExpiresAt > +clock() + CREDENTIAL_MARGIN_MS)
            return credential;
        }
        const next = acquire();
        reused = next;
        const credential = await next.catch((error: unknown) => {
          if (reused === next) reused = undefined;
          throw error;
        });
        if (credential.kind !== 'usable' && reused === next) reused = undefined;
        return credential;
      },
    };
  }
  const conversions = createShortMemo<readonly CurrencyConversion[]>(
    MAX_STORE_CONVERSIONS,
    STORE_CONVERSIONS_MS,
    () => +clock(),
  );
  /**
   * Shared by the configuration and every quote: the read is expensive and a public caller can ask for it, so a store
   * has at most one per country a minute, also when it shows no rate or two. Failures are not kept.
   */
  const storeConversions: QuoteAuthorityPorts['catalog']['resolveStoreConversions'] = ({
    shopId,
    installationGeneration,
    context: { country },
  }) => {
    const scope = { shopId, installationGeneration };
    return conversions.read(JSON.stringify([shopId, installationGeneration, country]), () =>
      resolveStoreConversions(
        { ...scope, context: { country } },
        {
          transport: createShopifyAdminGraphqlReadTransport({ credentials: credentials(scope), fetchImpl, now: clock }),
        },
      ),
    );
  };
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
  function ports(scope: ArtworkScope): QuoteAuthorityPorts & { renewalStore: QuoteRenewalStore } {
    if (scope.kind !== 'guest' || !scope.ownerHash || !/^[a-f0-9]{64}$/.test(scope.ownerHash))
      throw new Error('Buyer resource ownership unavailable');
    const artwork = createArtworkUsabilityPort(input.core.artwork, clock, scope);
    const credentialSource = credentials(scope);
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
          // Before the shared subscription cache, not only beneath it in the Partner fetch (#390).
          readSubscription: fenceGuarded('Subscription read', (target) => input.readSubscription(target)),
          credentials: credentialSource,
          catalogTransport: createShopifyAdminGraphqlReadTransport({
            credentials: credentialSource,
            fetchImpl,
            now: clock,
          }),
          storeConversions,
          artwork,
          signing: { keyId: selected.id, signer },
          maxLineFlags: input.maxLineFlags,
          readiness,
          clock,
          fetchImpl,
        });
        return composed;
      }));
    return {
      clock,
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
        resolveStoreConversions: (target) => proposalStage('variant', () => storeConversions(target)),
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
        issue: async (target) => (await compose()).authorization.issue(target),
      },
      store: {
        resolveBuyerAcceptance: (target) => input.core.acceptedQuotes.resolveBuyerAcceptance(target),
        findCompleted: async (target) => (await compose()).store.findCompleted(target),
        async accept(target, commit) {
          const ports = await compose();
          // Provider, credential and release reads completed before this fence. Inside it only stored
          // facts (on the fence connection) and the signer run; provider IO is refused (#390).
          return proposalStage('persistence', () => ports.store.accept(target, () => runSigningFence(commit)));
        },
      },
      // Renewal, like acceptance, re-prices and observes readiness before its fence (#386); its signing
      // callback runs in the same signing-fence context, so no provider request, credential acquisition
      // or release read can start under the shop lock.
      renewalStore: {
        getOwned: (target) => input.core.renewalQuotes.getOwned(target),
        findCompleted: (target) => input.core.renewalQuotes.findCompleted(target),
        renew: (target, commit) =>
          proposalStage('persistence', () => input.core.renewalQuotes.renew(target, () => runSigningFence(commit))),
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

  const plans = input.entitlementPolicy.plans;
  const tieredCatalog = plans.some((plan) => plan.planHandle === 'insignia-pro');
  const limitedPlan = plans.some((plan) => planIncludedProducts(plan) !== null);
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
    ...((tieredCatalog || limitedPlan) && {
      async presentationAccess(scope) {
        const current = await active(scope);
        const identity = {
          appId: `gid://shopify/App/${appId}`,
          shopId: `gid://shopify/Shop/${current.shopifyShopId}`,
          tenantShopId: scope.shopId,
          installationGeneration: scope.installationGeneration,
        };
        const raw = await input.readSubscription(identity);
        const bound = await bindProviderSubscription(raw, identity, input.core.tenants);
        const access = projectEntitlement(bound, input.entitlementPolicy, {
          ...identity,
          now: clock(),
          maxAgeMs: LAST_GOOD_ANSWER_MS,
        });
        const places = access.includedProducts;
        const planned = access.qualifyingUsageDisposition === 'NOT_METERED';
        const allowed =
          planned &&
          (places === null ||
            (await input.core.includedProducts.read(scope, places)).productIds.includes(scope.productId));
        return {
          allowed,
          // Certain only with a recent answer: an older one (#1305) may miss a bigger plan. An active plan that
          // isn't recognized is no answer about this product.
          notInPlan:
            !allowed &&
            access.freshness === 'fresh' &&
            (planned || !access.active) &&
            +clock() - Date.parse(bound.observedAt) <= input.entitlementPolicy.maxAgeMs,
          allowsDeferredArtwork: !tieredCatalog || access.features.includes('m5.logo-later'),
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
    async availability(scope, productId, variantIds, context) {
      if (
        !/^[1-9][0-9]{0,19}$/.test(productId) ||
        variantIds.length < 1 ||
        variantIds.length > 32 ||
        new Set(variantIds).size !== variantIds.length ||
        variantIds.some((id) => !/^[1-9][0-9]{0,19}$/.test(id))
      )
        throw new Error('Buyer availability selection invalid');
      const credentialSource = credentials(scope);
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
    storeConversions,
    async catalog(scope, productId, context) {
      const credentialSource = credentials(scope);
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
      const prices = new Map<string, { minor?: string; currency: string }>();
      if (context) {
        for (const snapshot of pricesResult.value) {
          // A currency Insignia does not know has no price here; the config read then refuses it.
          const exponent = currencyExponent(snapshot.currencyCode);
          prices.set(snapshot.variantId, {
            ...(exponent !== undefined && { minor: parseShopifyMinor(snapshot.amount, exponent).toString() }),
            currency: snapshot.currencyCode,
          });
        }
        if (new Set([...prices.values()].map((price) => price.currency)).size !== 1)
          throw new Error('Mixed variant currency');
      }
      return {
        title: product.title,
        ...(input.maxLineFlags === 3 && { handle: product.handle }),
        ...(context && {
          currency: [...prices.values()][0]?.currency,
          conversions: pricesResult.value.map((snapshot) => snapshot.conversion),
        }),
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
