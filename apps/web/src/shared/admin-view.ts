import type { ConfigRejectionCode, PublishEligibilityCode } from './config-rejection.ts';

export type ProductConfigurationSummary = {
  state: 'not_configured' | 'draft' | 'published';
  methods: string[] | null;
  locations: string[] | null;
  draftVersion?: string;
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
  variantsCount?: { count: number; precision: 'EXACT' | 'AT_LEAST' };
  images?: { id: string; url: string; width: number; height: number; alt: string }[];
  imagesTruncated?: boolean;
  options?: { id: string; name: string; values: string[] }[];
  tags?: string[];
  collections?: { id: string; title: string }[];
  collectionsTruncated?: boolean;
  methodSetup?: { methodId: string; locations: number; pricedLocations: number }[];
  onlineStoreUrl?: string | null;
  onlineStorePreviewUrl?: string | null;
  isGiftCard?: true;
}

export type PublicationState =
  | 'DRAFT'
  | 'PUBLISH_REQUESTED'
  | 'REMOTE_PENDING'
  | 'ACTIVE'
  /** A field holds a value Insignia didn't write. Publish again. */
  | 'CONFLICT'
  | 'FAILED';

export interface ConfigView {
  product: CatalogProduct;
  storePreparingUntil?: string;
  config: null | {
    configId: string;
    installationGeneration: string;
    draftVersion: string;
    draft: unknown;
    publishedSetup?: import('@insignia/contracts').SelectedProductSetup | null;
    publishedCurrency?: string | undefined;
    currentShopCurrency: string | null;
    publication: {
      state: PublicationState;
      revisionId: string | null;
      sourceDraftVersion: string | null;
      requestKey: string | null;
      quiet?: boolean;
      activeRevisionId?: string | null;
      inEffect?: boolean;
      takingOff?: boolean;
      reason: string | null;
      functionReadiness: string | null;
    };
    publishEligibility: {
      allowed: boolean;
      reason: string | null;
      code?: 'FREE_PRODUCT_TAKEN';
      refusalCode?: PublishEligibilityCode;
    };
  };
}

export type CommandOutcome =
  | { kind: 'created'; configId: string; draftVersion?: string; installationGeneration?: string; draft?: unknown }
  | { kind: 'saved'; draftVersion: string; view?: ConfigView }
  | { kind: 'accepted'; state: PublicationState; revisionId?: string }
  /**
   * Re-send the same request with a token valid for at least `minimumValidityMs`, after
   * `retryAfterMs` when the server is stopping.
   */
  | { kind: 'resend'; revisionId?: string; minimumValidityMs: number; message: string; retryAfterMs?: number }
  | { kind: 'conflict'; message: string }
  | {
      kind: 'invalid';
      code: ConfigRejectionCode;
      noEffect?: true;
      message: string;
      validationIssues?: { path: string; message: string; code?: string; groupName?: string; viewName?: string }[];
    };
