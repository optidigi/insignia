/** The package root exposes scoped durable operations, never Kysely executors. */

export { reportPoolClientErrors } from './client/pool-errors.js';
export {
  CredentialAuthenticationError,
  type CredentialKeyRing,
  MissingCredentialKeyError,
} from './credentials/envelope.js';
export { createDurableCore, type DurableCore, type DurableTransaction } from './durable-core.js';
export { canonicalJson, revisionContentHash, sha256CanonicalJson } from './hash/canonical.js';
export { type BuyerProposal, type BuyerRepository, type BuyerScope, BuyerStateError } from './repositories/buyer.js';
export { CONFIG_DRAFT_STORAGE_VERSION, type ConfigRecord, type RevisionRecord } from './repositories/config.js';
export {
  type CurrentPublication,
  publicationEnded,
  publicationOpen,
  publicationRunning,
} from './repositories/current-publication.js';
export type { CustomerPrivacyProcessing, CustomerPrivacyRepository } from './repositories/customer-privacy.js';
export type {
  AskedProblemKind,
  DashboardChange,
  DashboardProblem,
  ReportedProblemKind,
} from './repositories/dashboard.js';
export type { LeftoverFieldsPage, LeftoverProductFieldsRepository } from './repositories/leftover-product-fields.js';
export type { LivePriceUse, PreparedDrafts } from './repositories/live-prices.js';
export { createMerchantPreviewRepository } from './repositories/merchant-preview.js';
export type {
  ProductDeleteOutcome,
  ProductPresenceBatch,
  ProductPresenceRepository,
} from './repositories/product-presence.js';
export { PublicationAnchorConflictError } from './repositories/production-publication.js';
export {
  PURCHASE_RECEIPT_ATTEMPTS,
  PURCHASE_RECEIPT_RETRY_BASE_SECONDS,
  PURCHASE_RECEIPT_RETRY_CAP_SECONDS,
  type PurchaseDesignPayload,
  type PurchaseRecord,
  type PurchaseRepository,
  type PurchaseResult,
  type PurchaseScope,
  PurchaseStateError,
  webhookIdParsingSupported,
} from './repositories/purchase.js';
export {
  assertPurchaseDiscoveryBudget,
  type PurchaseDiscoveryClaim,
  type PurchaseDiscoverySkip,
  type PurchaseDiscoverySkipRetry,
} from './repositories/purchase-cursors.js';
export type {
  AcquisitionAttempt,
  AcquisitionIdentity,
  AcquisitionReservation,
  ClaimIdentity,
  CredentialAcquire,
  CredentialIdentity,
  ExpiringOfflinePair,
  StorefrontTokenRecord,
} from './repositories/shop-credentials.js';
export {
  ShopifyDeliveryConflictError,
  type ShopifyWebhookReceipt,
  type ShopifyWebhookState,
  type VerifiedShopifyDelivery,
  type WebhookPayloadErasure,
  type WebhookQueueHandoffOutcome,
  type WebhookQueueHandoffState,
} from './repositories/shopify-webhooks.js';
export type { SiteVisitorsRepository } from './repositories/site-visitors.js';
export type { StoreAnalytics, StoreAnalyticsRepository } from './repositories/store-analytics.js';
export type { Operator, OperatorChange, StoresChange, SwitchList } from './repositories/store-switches.js';
export type {
  ActiveAuthorizationScope,
  ManagedInstallationIdentity,
  ManagedInstallationInput,
  ManagedInstallationResult,
  ManagedInstallationState,
  ShopRecord,
} from './repositories/tenant.js';
export { ManagedInstallationError } from './repositories/tenant.js';
export { createSignerKeyStore } from './signer-store.js';
export { createDashboardFacts, createSwitchboard, type DashboardFacts, type Switchboard } from './switchboard.js';
