import type { ConfigRejectionCode, PublishEligibilityCode } from './config-rejection.ts';

/** Browser-safe Admin response shapes. Values are produced by authenticated server commands. */
export type ProductConfigurationSummary = {
  state: 'not_configured' | 'draft' | 'published';
  methods: string[] | null;
  locations: string[] | null;
  /** The saved draft this describes; removing the setup names it. Absent without a setup. */
  draftVersion?: string;
  /** Its publication still applies in the store, so the setup can't be removed; also true while buyers can't order it. */
  inEffect?: boolean;
};

export interface CatalogProduct {
  id: string;
  title: string;
  status: string;
  imageUrl: string | null;
  variants: {
    id: string;
    title: string;
    imageUrl: string | null;
    selectedOptions: { name: string; value: string }[];
  }[];
  configurationSummary?: ProductConfigurationSummary;
  variantsTruncated?: boolean;
  /** Shopify's whole-product variant total; `variants` holds only a bounded first slice in list reads. */
  variantsCount?: { count: number; precision: 'EXACT' | 'AT_LEAST' };
  images?: { id: string; url: string; width: number; height: number; alt: string }[];
  imagesTruncated?: boolean;
  options?: { id: string; name: string; values: string[] }[];
  tags?: string[];
  collections?: { id: string; title: string }[];
  collectionsTruncated?: boolean;
  methodSetup?: { methodId: string; locations: number; pricedLocations: number }[];
  /** The product's page in the store; null while shoppers can't open it there. */
  onlineStoreUrl?: string | null;
  /** Shopify's preview of that page, also for a draft product. */
  onlineStorePreviewUrl?: string | null;
  /** Shopify can't sell a gift card customized: it can't be set up or published. */
  isGiftCard?: true;
}

export type PublicationState =
  | 'DRAFT'
  | 'PUBLISH_REQUESTED'
  | 'REMOTE_PENDING'
  | 'REMOTE_READY_ACTIVATION_PENDING'
  | 'ACTIVATION_WAITING_RELEASE'
  | 'ACTIVATION_WAITING_HOLD'
  | 'HELD_ACTIVATION_PENDING'
  | 'ACTIVATED_RESTORATION_PENDING'
  | 'RESTORATION_CONFLICT'
  | 'ACTIVE'
  | 'CONFLICT'
  | 'OPERATOR_HOLD'
  | 'FAILED'
  /** #466: Insignia is putting an abandoned publication's product back as it was. */
  | 'ABANDONMENT_RESTORING'
  /** #466: an abandoned publication was undone; the product is back as it was. Publish again. */
  | 'ABANDONED_RESTORED'
  /** #466: a publication hold may keep the product unavailable; Insignia support has to check it. */
  | 'HOLD_NEEDS_SUPPORT';

export interface ConfigView {
  product: CatalogProduct;
  /** While a new store's checkout Functions are in their wait (spec §6.2): when a publish can succeed (ISO 8601). */
  storePreparingUntil?: string;
  config: null | {
    configId: string;
    installationGeneration: string;
    draftVersion: string;
    draft: unknown;
    publishedSetup?: import('@insignia/contracts').SelectedProductSetup | null;
    currentShopCurrency: string | null;
    publication: {
      state: PublicationState;
      revisionId: string | null;
      sourceDraftVersion: string | null;
      requestKey: string | null;
      /** #1161: no step of this request was recorded for a minute, so it has almost certainly stopped. */
      quiet?: boolean;
      activeRevisionId?: string | null;
      /** Its publication still applies in the store, so the setup can't be removed; also true while buyers can't order it. */
      inEffect?: boolean;
      /** The latest request takes customization off the product; absent for a publish and once it is off. */
      takingOff?: boolean;
      /** Only with an undone `takingOff`: shoppers can customize the product again. */
      stillCustomizable?: boolean;
      reason: string | null;
      requiresAllChannelHold: boolean | null;
      functionReadiness: string | null;
    };
    publishEligibility: {
      allowed: boolean;
      reason: string | null;
      /** Present only on Free's refusal of a second product. */
      code?: 'FREE_PRODUCT_TAKEN';
      /** Why a refusal is one, for the admin to say in the merchant's language; present on every refusal. */
      refusalCode?: PublishEligibilityCode;
      /** FREE_PRODUCT_TAKEN only: the title of the product holding Free, when the server could read it. */
      freeProductTitle?: string;
    };
  };
}

export type CommandOutcome =
  /** #713: the created draft, its version and installation; sent only to a request with X-Insignia-Create-Result: version, and absent on a replay of an older receipt. */
  | { kind: 'created'; configId: string; draftVersion?: string; installationGeneration?: string; draft?: unknown }
  /** #656: `view`, the saved view read after the save committed; sent only to a request with X-Insignia-Save-Result: view,
   * and absent when it could not be read. */
  | { kind: 'saved'; draftVersion: string; view?: ConfigView }
  | { kind: 'accepted'; state: PublicationState; revisionId?: string }
  /** #468: the staff session ended between publication steps; re-send the same request with a
   * session token valid for at least `minimumValidityMs`. `retryAfterMs`, from a server that is stopping (#1161):
   * wait that long first, so the request reaches the next one. */
  | { kind: 'resend'; revisionId?: string; minimumValidityMs: number; message: string; retryAfterMs?: number }
  | { kind: 'conflict'; message: string }
  | {
      kind: 'invalid';
      /** Stable reason; see config-rejection.ts. */
      code: ConfigRejectionCode;
      noEffect?: true;
      message: string;
      /** `code`, `groupName` and `viewName` come with publication problems the admin translates. */
      validationIssues?: { path: string; message: string; code?: string; groupName?: string; viewName?: string }[];
    };
