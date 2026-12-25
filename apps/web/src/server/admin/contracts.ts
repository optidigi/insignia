/** Server-only integration seam. The integrator supplies verified online identity,
 * bounded catalog reads and durable config/publication commands. None of these
 * ports may trust a shop, product or staff identity from the browser body. */

import type { ExpectedFunctionBuild } from '@insignia/application';
import type {
  IncludedProductsPage,
  MethodConfiguration,
  OrderFulfillmentStatus,
  VersionedMethodConfiguration,
} from '@insignia/contracts';
import type { LivePriceUse } from '@insignia/database';
import type { CatalogProductIdentity, FunctionOwnership } from '@insignia/shopify';
import type { CatalogProduct, CommandOutcome, ConfigView } from '../../shared/admin-view.js';
import type { BillingView } from '../../shared/billing-view.js';
import type { MerchantMediaService } from './merchant-media.js';
import type { SigningOwnerAction } from './signing-owner-action.js';

export type { CatalogProduct, CommandOutcome, ConfigView } from '../../shared/admin-view.js';
/** The configuration command a 422 rejected; 'command' when the request named none validly. */
export type ConfigRejectionAction = import('@insignia/observability').AdminConfigAction;
export type ConfigurationFilter = 'configured' | 'draft' | 'published';
/** `configuration` lists the shop's own setups; without it the list is the store's whole Shopify catalog. */
export type CatalogListInput = {
  query: string;
  /** From the previous page of the same list: a product number for setups, Shopify's cursor for the catalog. */
  cursor: string | null;
  limit: number;
  configuration?: ConfigurationFilter;
};
/** What Shopify shows for an order in a list; the status and total are absent when this version can't read them. */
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
  /** The end of this actor's authority. Usually the session token's or online grant's expiry,
   * whichever is first; for a publish request, its accepted time plus 60 s (see auth.ts). */
  expiresAtMs: number;
  /** The App Bridge session token's own expiry. A step that re-uses the token itself (signing
   * provisioning) needs it; a publish's other steps run on the online grant to `expiresAtMs`. */
  sessionTokenExpiresAtMs?: number;
  canRead: boolean;
  canEdit: boolean;
  /** The store's owner, whatever their scopes. Order rights never imply it. */
  isAccountOwner?: boolean;
  /** Order access (`read_orders`) of the app, this staff member and the current installation. */
  canReadOrders?: boolean;
  /** Private artwork follows order access; product scopes alone never suffice. */
  canReadArtwork?: boolean;
  /** Order access together with product editing. */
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
  /** The live products a new price of this method changes at once when it is saved, and those that only have prices of
   * their own. */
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
  /** Whether Shopify's order has a customized line; null when Shopify doesn't return it. */
  orderCustomized?(actor: AdminActor, orderId: string): Promise<boolean | null>;
  appOrigin: string;
  /** Read-only authoritative subscription observation; never creates or changes a plan. */
  billing?(actor: AdminActor): Promise<BillingView>;
  /** Database-only setup facts for Home's getting-started steps; makes no Shopify call. `storePreparingUntil`:
   * while a new store's Functions are in their wait (spec §6.2), when a publish can succeed (ISO 8601). With
   * `prepare` it first starts that wait, as a draft write does, on a store that has not. `firstPublishedAt`: while a
   * product is published, when this installation's first one went live (ISO 8601). */
  setupStatus?(
    actor: AdminActor,
    prepare?: boolean,
  ): Promise<{ hasPublishedProduct: boolean; firstPublishedAt?: string; storePreparingUntil?: string }>;
  /** Fixed private owner allocation; absence does not authorize key setup. */
  signingOwner?: SigningOwnerAction;
  /** Must verify the Shopify session token on every request and bind it to an online
   * staff grant and the active installation, including reinstall/deactivation
   * invalidation. A verified grant and a durably fenced installation observation may
   * be reused (see auth.ts); `fresh` (staff-sensitive actions) never reuses either. */
  authenticate(request: Request, options?: import('./auth.js').AdminAuthenticationOptions): Promise<AdminActor | null>;
  /** HTTP-only rejected boundary observation; no request, claims or error crosses this port. */
  recordAuthenticationRejection?(stage: 'BEARER_MISSING' | 'BEARER_MALFORMED' | 'AUTHENTICATED_ACTOR_REJECTED'): void;
  /** Configuration-route 422 observation: action and reason code only, never request or draft content. */
  recordConfigRejection?(rejection: {
    action: ConfigRejectionAction;
    code: import('../../shared/config-rejection.js').ConfigRejectionCode;
  }): void;
  /** Unexpected-failure (503) observation: route, method and the reduced error only, never its
   * message, the request, the actor or any identifier. Must not throw into the response path. */
  recordAdminFailure?(failure: import('@insignia/observability').AdminFailureDiagnostic): void;
  /** One finite-stage timing summary per publish request; never request, actor or merchant data.
   * Must not throw into the response path. */
  recordPublicationTiming?(timing: import('@insignia/observability').PublicationTimingDiagnostic): void;
  /** One finite-stage timing summary per configuration read, draft save or draft create (#713); never
   * request, actor or merchant data. Must not throw into the response path. */
  recordConfigTiming?(timing: import('@insignia/observability').ConfigTimingDiagnostic): void;
  /** Read-only technical observations; presence alone is never activation admission. */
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
    functions: FunctionOwnership;
    trustedRelease: { recordId: string; activeAppVersionRef: string; expectedBuild: ExpectedFunctionBuild } | null;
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
    /** One light read of the product's identity and the shop currency, for draft save and create (#713). */
    identity(actor: AdminActor, productId: string): Promise<CatalogProductIdentity>;
  };
  /** Choosing which products a limited plan keeps for sale (#1332). Product numbers throughout. */
  includedProducts?: {
    list(
      actor: AdminActor,
      input: {
        places: number;
        /** The product that is being published, which found no free place. */
        publishing: string | null;
        /** Only these, instead of a page. */
        ids: string[] | null;
        query: string;
        cursor: string | null;
      },
    ): Promise<IncludedProductsPage>;
    /** `changed` stores nothing: the plan, the choice or a product isn't what the merchant saw. */
    choose(
      actor: AdminActor,
      input: { places: number; productIds: string[]; version: string },
    ): Promise<'chosen' | 'changed' | 'denied'>;
  };
  /** Commands own M2 validation, M3 CAS/idempotency and M4 publication. */
  configs: {
    reconcile?(
      actor: AdminActor,
      productId: string,
      input: { stage: 'create' | 'save' | 'publish'; operationKey: string; authority: string },
    ): Promise<{ kind: 'resolved'; publicationRecorded?: boolean }>;
    /** `product` is the route's own catalog read of this product for this request (#713), finished or still
     * in flight. A missing product rejects with ConfigProductNotFoundError. */
    read(
      actor: AdminActor,
      productId: string,
      product?: CatalogProduct | Promise<CatalogProduct | null>,
    ): Promise<ConfigView>;
    /** `source` is the route's own identity read for this request (#713); the command reads none again. */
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
    /** Removes the setup of a product that isn't live, if its saved draft is still `draftVersion`; 'live' and
     * 'changed' change nothing. */
    remove?(
      actor: AdminActor,
      productId: string,
      input: { draftVersion: string; idempotencyKey: string },
      source?: CatalogProductIdentity,
    ): Promise<'removed' | 'live' | 'changed'>;
    /** #656 O3: the publish reads with no effect, started alongside the request's fresh staff exchange and
     * handed to `publish` as `input.readAhead`. */
    readAhead?(
      actor: AdminActor,
      productId: string,
      input: { configId: string; draftVersion: string; idempotencyKey: string },
    ): import('../merchant-config.js').PublishReadAhead;
    /** Makes sure a new store's Function wait has started and answers until when this product cannot be published yet
     * (spec §6.2); null when nothing is known to hold it. */
    preparingUntil?(actor: AdminActor, productId: string): Promise<string | null>;
    /** `input.product` is the route's own catalog read for this request (#656); publish reads none again. */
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
        /** Take customization off the product instead of publishing its draft (action `take-off`). */
        takeOff?: boolean;
      },
    ): Promise<CommandOutcome>;
  };
}
