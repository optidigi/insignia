/** None of these ports may trust a shop, product or staff identity from the browser body. */

import type { StoreRelease } from '@insignia/application';
import type {
  IncludedProductsPage,
  MethodConfiguration,
  OrderFulfillmentStatus,
  VersionedMethodConfiguration,
} from '@insignia/contracts';
import type { LivePriceUse } from '@insignia/database';
import type { CatalogProductIdentity } from '@insignia/shopify';
import type { CatalogProduct, CommandOutcome, ConfigView } from '../../shared/admin-view.js';
import type { BillingView } from '../../shared/billing-view.js';
import type { MerchantMediaService } from './merchant-media.js';
import type { SigningOwnerAction } from './signing-owner-action.js';

export type { CatalogProduct, CommandOutcome, ConfigView } from '../../shared/admin-view.js';
export type ConfigRejectionAction = import('@insignia/observability').AdminConfigAction;
export type ConfigurationFilter = 'configured' | 'draft' | 'published';
export type CatalogListInput = {
  query: string;
  cursor: string | null;
  limit: number;
  configuration?: ConfigurationFilter;
};
export type OrderSummary = {
  name: string | null;
  fulfillmentStatus?: OrderFulfillmentStatus;
  currentTotal?: { minor: string; currency: string };
};

export interface AdminActor {
  shop: string;
  shopId: string;
  installationId: string;
  tenantShopId: string;
  installationGeneration: string;
  staffId: string;
  sessionId: string;
  /**
   * For a publish request, its accepted time plus 60 s; otherwise the session token's or online
   * grant's expiry.
   */
  expiresAtMs: number;
  /** A step that re-uses the session token itself (signing provisioning) needs this. */
  sessionTokenExpiresAtMs?: number;
  canRead: boolean;
  canEdit: boolean;
  /** The store's owner, whatever their scopes. Order rights never imply it. */
  isAccountOwner?: boolean;
  canReadOrders?: boolean;
  canReadArtwork?: boolean;
  canUploadArtwork?: boolean;
}

export type MethodTemplate = { id: string; name: string; version: string };
export type MethodOutcome =
  { kind: 'created' | 'saved'; method: MethodTemplate } | { kind: 'deleted' } | { kind: 'conflict'; message: string };
export type MethodConfigurationOutcome =
  { kind: 'created' | 'saved'; method: VersionedMethodConfiguration } | { kind: 'conflict'; message: string };
export interface MethodLibrary {
  catalog?(actor: AdminActor): Promise<{
    methods: VersionedMethodConfiguration[];
    shop?: string;
    authority?: string;
    currency?: string;
    canEdit?: boolean;
  }>;
  saveConfiguration?(
    actor: AdminActor,
    value: MethodConfiguration,
    expectedVersion: string | null,
    key: string,
    expectedAuthority?: string,
    expectedCurrency?: string,
  ): Promise<MethodConfigurationOutcome>;
  livePrices?(actor: AdminActor, id: string): Promise<LivePriceUse>;
  list(actor: AdminActor): Promise<{ methods: MethodTemplate[] }>;
  create(actor: AdminActor, name: string, key: string): Promise<MethodOutcome>;
  rename(actor: AdminActor, id: string, version: string, name: string, key: string): Promise<MethodOutcome>;
  delete(
    actor: AdminActor,
    id: string,
    version: string,
    key: string,
    expectedAuthority?: string,
  ): Promise<MethodOutcome>;
}
export interface AdminServices {
  media?: MerchantMediaService;
  preferences?: import('./preferences.js').MerchantPreferences;
  assertPurchaseAccess?(actor: AdminActor): Promise<void>;
  methods?: MethodLibrary;
  shopTimeZone?(actor: AdminActor): Promise<string>;
  orderSummaries?(actor: AdminActor, orderIds: string[]): Promise<Record<string, OrderSummary>>;
  orderPresentation?(
    actor: AdminActor,
    target: import('@insignia/shopify').OrderPresentationTarget,
  ): Promise<import('@insignia/shopify').OrderPresentation | null>;
  orderCustomized?(actor: AdminActor, orderId: string): Promise<boolean | null>;
  appOrigin: string;
  billing?(actor: AdminActor): Promise<BillingView>;
  /**
   * No Shopify call. `storePreparingUntil`: when a new store's Function wait ends (ISO 8601);
   * `prepare` starts that wait.
   */
  setupStatus?(
    actor: AdminActor,
    prepare?: boolean,
  ): Promise<{ hasPublishedProduct: boolean; firstPublishedAt?: string; storePreparingUntil?: string }>;
  signingOwner?: SigningOwnerAction;
  /**
   * Verifies the Shopify session token on every request and binds it to an online staff grant and
   * the active installation.
   */
  authenticate(request: Request, options?: import('./auth.js').AdminAuthenticationOptions): Promise<AdminActor | null>;
  recordAuthenticationRejection?(stage: 'BEARER_MISSING' | 'BEARER_MALFORMED' | 'AUTHENTICATED_ACTOR_REJECTED'): void;
  recordConfigRejection?(rejection: {
    action: ConfigRejectionAction;
    code: import('../../shared/config-rejection.js').ConfigRejectionCode;
  }): void;
  recordAdminFailure?(failure: import('@insignia/observability').AdminFailureDiagnostic): void;
  recordPublicationTiming?(timing: import('@insignia/observability').PublicationTimingDiagnostic): void;
  recordConfigTiming?(timing: import('@insignia/observability').ConfigTimingDiagnostic): void;
  inspectReadiness?(actor: AdminActor): Promise<{
    version: 'm5-admin-technical-readiness-v1';
    observedAt: string;
    shop: string;
    shopId: string;
    tenantShopId: string;
    installationGeneration: string;
    externalInstallationId: string;
    canRead: boolean;
    canEdit: boolean;
    ianaTimezone: string;
    merchantDay: number;
    store: StoreRelease;
    signingKeyPresent: boolean;
    publicConfigPresent: boolean;
    commercialConfigured: boolean;
  }>;
  catalog: {
    list(
      actor: AdminActor,
      input: CatalogListInput,
    ): Promise<{ products: CatalogProduct[]; nextCursor: string | null }>;
    get(actor: AdminActor, productId: string): Promise<CatalogProduct | null>;
    identity(actor: AdminActor, productId: string): Promise<CatalogProductIdentity>;
  };
  includedProducts?: {
    list(
      actor: AdminActor,
      input: {
        places: number;
        publishing: string | null;
        ids: string[] | null;
        query: string;
        cursor: string | null;
      },
    ): Promise<IncludedProductsPage>;
    choose(
      actor: AdminActor,
      input: { places: number; productIds: string[]; version: string },
    ): Promise<'chosen' | 'changed' | 'denied'>;
  };
  configs: {
    reconcile?(
      actor: AdminActor,
      productId: string,
      input: { stage: 'create' | 'save' | 'publish'; operationKey: string; authority: string },
    ): Promise<{ kind: 'resolved'; publicationRecorded?: boolean }>;
    read(
      actor: AdminActor,
      productId: string,
      product?: CatalogProduct | Promise<CatalogProduct | null>,
    ): Promise<ConfigView>;
    create(
      actor: AdminActor,
      productId: string,
      idempotencyKey: string,
      authority?: string,
      source?: CatalogProductIdentity,
    ): Promise<CommandOutcome>;
    save(
      actor: AdminActor,
      productId: string,
      input: { configId: string; draftVersion: string; draft: unknown; idempotencyKey: string; authority?: string },
      source?: CatalogProductIdentity,
    ): Promise<CommandOutcome>;
    remove?(
      actor: AdminActor,
      productId: string,
      input: { draftVersion: string; idempotencyKey: string },
      source?: CatalogProductIdentity,
    ): Promise<'removed' | 'live' | 'changed'>;
    /** The publish reads with no effect, started alongside the fresh staff exchange. */
    readAhead?(
      actor: AdminActor,
      productId: string,
      input: { configId: string; draftVersion: string; idempotencyKey: string },
    ): import('../merchant-config.js').PublishReadAhead;
    preparingUntil?(actor: AdminActor, productId: string): Promise<string | null>;
    publish(
      actor: AdminActor,
      productId: string,
      input: {
        configId: string;
        draftVersion: string;
        idempotencyKey: string;
        authority?: string;
        product?: CatalogProduct;
        readAhead?: import('../merchant-config.js').PublishReadAhead;
        takeOff?: boolean;
      },
    ): Promise<CommandOutcome>;
  };
}
