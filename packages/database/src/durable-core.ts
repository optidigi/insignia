import type {
  AcceptedQuoteResult,
  ArtworkStore,
  CommandRepository,
  EffectiveQuoteRevision,
  MerchantPreviewStore,
  OutboxRepository,
  QuoteAcceptanceStore,
  QuoteRenewalStore,
  SigningKeyStore,
  TransactionRunner,
} from '@insignia/application';
import { BuyerAcceptanceDeclinedError } from '@insignia/application';
import {
  type MerchantPresentation,
  MerchantPresentationSchema,
  type MethodConfiguration,
  type VersionedMethodConfiguration,
} from '@insignia/contracts';
import { type GeometryV1, validateGeometry, validateGeometryBridge } from '@insignia/visualizer/geometry';
import type { Transaction } from 'kysely';
import { sql } from 'kysely';
import type { Pool } from 'pg';
import { createDatabase, type Database, type DatabaseExecutor } from './client/database.js';
import type { CredentialKeyRing } from './credentials/envelope.js';
import { sha256CanonicalJson } from './hash/canonical.js';
import { PgAcceptedQuoteRepository } from './repositories/accepted-quote.js';
import { createArtworkRepository } from './repositories/artwork.js';
import { type BuyerRepository, createBuyerRepository } from './repositories/buyer.js';
import { PgCommandRepository } from './repositories/command/pg-command-repository.js';
import {
  type ConfigRecord,
  createConfigRepository,
  createConfigRepositoryInternal,
  type RevisionRecord,
} from './repositories/config.js';
import {
  type ConfigSummaryRecord,
  firstPublishedAt,
  hasPublishedConfig,
  isConfigInEffect,
  listConfiguredProducts,
  type PublishedProduct,
  readConfigSummaries,
} from './repositories/config-summary.js';
import { createCustomerArtworkRepository } from './repositories/customer-artwork.js';
import { type CustomerPrivacyRepository, createCustomerPrivacyRepository } from './repositories/customer-privacy.js';
import { PgOutboxRepository } from './repositories/delivery/pg-outbox-repository.js';
import {
  chooseIncludedProducts,
  createIncludedProductsRepository,
  type IncludedProducts,
  type IncludedProductsScope,
  takeIncludedPlace,
  type UpcomingProducts,
} from './repositories/included-products.js';
import {
  createLeftoverProductFieldsRepository,
  type LeftoverProductFieldsRepository,
  leftoverFieldsFencedUntil,
} from './repositories/leftover-product-fields.js';
import { createLivePriceRepository, type LivePriceRepository } from './repositories/live-prices.js';
import { createMerchantPreferencesRepository } from './repositories/merchant-preferences.js';
import { createMerchantPreviewRepository } from './repositories/merchant-preview.js';
import { createMethodCatalogRepository, type MethodTemplate } from './repositories/method-catalog.js';
import {
  createProductPresenceRepository,
  isShopifyProductDeleted,
  markShopifyProductDeleted,
  type ProductPresenceRepository,
} from './repositories/product-presence.js';
import { createProductionActivation, type ProductionActivationOptions } from './repositories/production-activation.js';
import { PgProductionPublication, type ProductionPublicationRemote } from './repositories/production-publication.js';
import { UNPREPARED_PUBLICATION_LAPSE } from './repositories/publication.js';
import {
  createPublicationAbandonment,
  type PublicationAbandonmentOptions,
} from './repositories/publication-abandonment.js';
import {
  createPublicationHoldOperator,
  type PublicationHoldOperatorOptions,
} from './repositories/publication-hold-operator.js';
import { createPurchaseRepository, type PurchaseRepository } from './repositories/purchase.js';
import { PgQuoteRenewalRepository } from './repositories/quote-renewal.js';
import {
  type AcquisitionAttempt,
  type AcquisitionIdentity,
  type AcquisitionReservation,
  type ClaimIdentity,
  type CredentialAcquire,
  type CredentialIdentity,
  createShopCredentialRepository,
  type ExpiringOfflinePair,
  type StorefrontTokenRecord,
} from './repositories/shop-credentials.js';
import {
  createShopifyWebhookRepository,
  type ShopifyWebhookReceipt,
  type ShopifyWebhookState,
  type VerifiedShopifyDelivery,
  type WebhookPayloadErasure,
  type WebhookQueueHandoffOutcome,
  type WebhookQueueHandoffState,
} from './repositories/shopify-webhooks.js';
import { PgSigningKeyRepository } from './repositories/signing-keys.js';
import {
  type ActiveAuthorizationScope,
  createTenantRepository,
  type ManagedInstallationInput,
  type ManagedInstallationResult,
  type ManagedInstallationState,
  type ShopRecord,
} from './repositories/tenant.js';
import { createTrustedReleaseReader } from './repositories/trusted-release.js';
import { createUninstallLifecycleRepository } from './repositories/uninstall-lifecycle.js';
import { createUninstallPrivacyRepository } from './repositories/uninstall-privacy.js';
import {
  createUsageDeliveryIntentRepository,
  type UsageDeliveryIntentRepository,
} from './repositories/usage-delivery-intent.js';
import { createUsageLedgerRepository, type UsageLedgerRepository } from './repositories/usage-ledger.js';

const transactionBrand: unique symbol = Symbol('insignia durable transaction');

/** A transaction may only be passed to the scoped repository methods below. */
export type DurableTransaction = { readonly [transactionBrand]: true };

type ConfigInput = {
  shopId: string;
  configId: string;
  externalProductId: string;
  draftSchemaVersion: string;
  draftValue: unknown;
};

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
export interface DurableCore {
  readonly customerArtwork: ReturnType<typeof createCustomerArtworkRepository>;
  readonly uninstallLifecycle: ReturnType<typeof createUninstallLifecycleRepository>;
  readonly uninstallPrivacy: ReturnType<typeof createUninstallPrivacyRepository>;
  readonly methodCatalog: {
    listConfigurations(transaction: DurableTransaction, shopId: string): Promise<VersionedMethodConfiguration[]>;
    saveConfiguration(
      transaction: DurableTransaction,
      shopId: string,
      configuration: MethodConfiguration,
      expectedVersion: string | null,
      currency?: string,
    ): Promise<VersionedMethodConfiguration | null>;
    list(transaction: DurableTransaction, shopId: string): Promise<MethodTemplate[]>;
    create(transaction: DurableTransaction, shopId: string, id: string, name: string): Promise<MethodTemplate | null>;
    rename(
      transaction: DurableTransaction,
      shopId: string,
      id: string,
      version: string,
      name: string,
    ): Promise<MethodTemplate | null>;
    delete(transaction: DurableTransaction, shopId: string, id: string, version: string): Promise<boolean>;
  };
  readonly preferences: {
    readWording(
      transaction: DurableTransaction,
      scope: { shopId: string; installationGeneration: string },
    ): ReturnType<ReturnType<typeof createMerchantPreferencesRepository>['readWording']>;
    read(
      transaction: DurableTransaction,
      shopId: string,
      shop: string,
      authority: string,
    ): ReturnType<ReturnType<typeof createMerchantPreferencesRepository>['read']>;
    save(
      transaction: DurableTransaction,
      shopId: string,
      shop: string,
      command: import('@insignia/contracts').MerchantPreferencesCommand,
    ): ReturnType<ReturnType<typeof createMerchantPreferencesRepository>['save']>;
  };
  /** #1332: which products a plan with a limited number of products includes. */
  readonly includedProducts: {
    read(scope: IncludedProductsScope, places: number): Promise<IncludedProducts>;
    upcoming(scope: IncludedProductsScope, places: number): Promise<UpcomingProducts>;
    published(shopId: string): Promise<PublishedProduct[]>;
    /** Both under the shop's lock. */
    take(
      transaction: DurableTransaction,
      scope: IncludedProductsScope,
      places: number,
      productId: string,
      gone?: readonly string[],
    ): Promise<'included' | 'full'>;
    choose(
      transaction: DurableTransaction,
      scope: IncludedProductsScope,
      places: number,
      productIds: readonly string[],
      version: string,
    ): Promise<'chosen' | 'changed'>;
  };
  readonly customerPrivacy: CustomerPrivacyRepository;
  /** #945: products/delete receipts and the presence sweep. */
  readonly productPresence: ProductPresenceRepository;
  /** #1331: a method's saved price, live in every product that uses it. */
  readonly livePrices: Omit<LivePriceRepository, 'save' | 'saveDrafts'> & {
    save(
      transaction: DurableTransaction,
      ...input: Tail<Parameters<LivePriceRepository['save']>>
    ): ReturnType<LivePriceRepository['save']>;
    saveDrafts(
      transaction: DurableTransaction,
      ...input: Tail<Parameters<LivePriceRepository['saveDrafts']>>
    ): ReturnType<LivePriceRepository['saveDrafts']>;
  };
  /** The product fields an earlier installation left in Shopify, and the fence of their removal. */
  readonly leftoverProductFields: LeftoverProductFieldsRepository & {
    /** Until when no publication of this product may be recorded; null when it may. Under the shop lock. */
    fencedUntil(transaction: DurableTransaction, shopId: string, productNumber: string): Promise<Date | null>;
  };
  readonly usageLedger: UsageLedgerRepository;
  readonly usageDeliveryIntents: UsageDeliveryIntentRepository;
  readonly purchases: PurchaseRepository;
  readonly buyers: BuyerRepository;
  readonly renewalQuotes: QuoteRenewalStore;
  readonly trustedReleaseRecords: ReturnType<typeof createTrustedReleaseReader>;
  readonly signingKeys: SigningKeyStore;
  readonly productionPublications: {
    create(input: {
      appId: string;
      remote: ProductionPublicationRemote;
    }): Pick<PgProductionPublication, 'prepare' | 'advance'>;
  };
  readonly productionActivations: {
    create(options: ProductionActivationOptions): ReturnType<typeof createProductionActivation>;
  };
  /** #466 B worker pass: automatic release of an abandoned publication hold. */
  readonly publicationAbandonment: {
    create(options: PublicationAbandonmentOptions): ReturnType<typeof createPublicationAbandonment>;
  };
  /** #466 A owner-run operator command (inspect, restore, resolve); one shop and config per call. */
  readonly publicationHoldOperator: {
    create(options: PublicationHoldOperatorOptions): ReturnType<typeof createPublicationHoldOperator>;
  };
  readonly acceptedQuotes: QuoteAcceptanceStore &
    Required<Pick<QuoteAcceptanceStore, 'resolveBuyerAcceptance'>> & {
      getEffective(shopId: string, productId: string): Promise<EffectiveQuoteRevision | null>;
    };
  readonly transactions: TransactionRunner<DurableTransaction>;
  readonly commands: CommandRepository<DurableTransaction> & {
    lookup(identity: { shopId: string; namespace: string; key: string }): Promise<{
      requestDigest: string;
      status: string;
      resultRef: string | null;
    } | null>;
  };
  readonly outbox: OutboxRepository<DurableTransaction> & {
    /** #963: erases up to `limit` (1-100) outbox payloads past purge_after; returns how many it erased. */
    eraseExpiredPayloads(limit: number): Promise<number>;
  };
  readonly configs: {
    listSelectedForMethod(
      transaction: DurableTransaction,
      shopId: string,
      catalogMethodId: string,
      lock?: boolean,
    ): Promise<ConfigRecord[]>;
    summaries(shopId: string, productIds: readonly string[]): Promise<ConfigSummaryRecord[]>;
    /** Product numbers of the shop's setups, newest setup first, after the given product number. */
    listProducts(
      shopId: string,
      input: { state?: 'draft' | 'published'; after: string | null; limit: number },
    ): Promise<string[]>;
    hasPublished(shopId: string): Promise<boolean>;
    /** When this installation first had a customizable product live (ISO 8601); publishing again never moves it. */
    firstPublishedAt(shopId: string): Promise<string | null>;
    /** Whether the product's publication is in effect in this installation, so its setup can't be removed. */
    inEffect(shopId: string, configId: string, transaction?: DurableTransaction): Promise<boolean>;
    /** #945, database-only: the shop's setup for this product number is marked as deleted in Shopify. */
    isShopifyDeleted(shopId: string, productNumber: string): Promise<boolean>;
    /** #945: marks the shop's setup for this product number as deleted in Shopify; draft and history stay. */
    markShopifyDeleted(transaction: DurableTransaction, shopId: string, productNumber: string): Promise<boolean>;
    createConfig(transaction: DurableTransaction, input: ConfigInput): Promise<ConfigRecord>;
    getConfig(shopId: string, configId: string): Promise<ConfigRecord | null>;
    getConfigInTransaction(
      transaction: DurableTransaction,
      shopId: string,
      configId: string,
    ): Promise<ConfigRecord | null>;
    getConfigForUpdate(transaction: DurableTransaction, shopId: string, configId: string): Promise<ConfigRecord | null>;
    getByProduct(shopId: string, productId: string): Promise<ConfigRecord | null>;
    getByProductForUpdate(
      transaction: DurableTransaction,
      shopId: string,
      productId: string,
    ): Promise<ConfigRecord | null>;
    updateDraft(
      transaction: DurableTransaction,
      input: {
        shopId: string;
        configId: string;
        expectedVersion: string;
        schemaVersion: string;
        draftValue: unknown;
      },
    ): Promise<{ kind: 'updated'; config: ConfigRecord } | { kind: 'conflict' }>;
    getRevision(shopId: string, revisionId: string): Promise<RevisionRecord | null>;
    getValidatedPublishedRevision(shopId: string, revisionId: string): Promise<RevisionRecord | null>;
    createValidatedRevision(
      transaction: DurableTransaction,
      input: {
        shopId: string;
        configId: string;
        revisionId: string;
        publishedValue: unknown;
        geometry: { version: string; value: unknown };
        presentation: unknown;
        sourceDraftVersion: string;
        sourceInstallationGeneration: string;
        mode: 'required' | 'optional';
        createdByRef: string;
        previewAssets?: { imageRevisionId: string; assetId: string }[];
      },
    ): Promise<RevisionRecord>;
    getRevisionGeometry(
      shopId: string,
      revisionId: string,
    ): Promise<{
      version: string;
      value: unknown;
      contentHash: string;
      mode: 'required' | 'optional';
    } | null>;
    getRevisionPresentation(shopId: string, revisionId: string): Promise<MerchantPresentation | null>;
    getRevisionSourceScope(
      shopId: string,
      revisionId: string,
    ): Promise<{ draftVersion: string; installationGeneration: string } | null>;
    getCurrentPublication(
      shopId: string,
      configId: string,
    ): Promise<{
      operationId: string;
      revisionId: string;
      phase: string;
      sourceDraftVersion: string | null;
      requestKey: string | null;
      mode: 'required' | 'optional';
      priorMode: 'required' | 'optional' | null;
      status: string;
      activationKind: string | null;
      reconciliationKind?: string | null;
      /** The activation row still carries an availability hold (#466: support copy only then). */
      holdPresent?: boolean;
      /** The pointer's request never prepared an operation and is older than
       * UNPREPARED_PUBLICATION_LAPSE, by the database clock (never for a historical operation). */
      unpreparedLapsed?: boolean;
      /** The pointer's request recorded no step for QUIET_PUBLICATION, by the database clock. */
      quiet?: boolean;
    } | null>;
    /** #466: the config's newest operation (current generation) when its hold was claimed or
     * restored as abandoned. A derived input; the next publication's sequence ends it. */
    getPublicationAbandonment(
      shopId: string,
      configId: string,
    ): Promise<{
      operationId: string;
      revisionId: string;
      kind: 'ABANDON_CLAIMED' | 'ABANDON_RESTORED';
      status: string;
      mode: 'required' | 'optional';
      sourceDraftVersion: string | null;
      requestKey: string | null;
    } | null>;
    getAvailabilityRecovery(
      shopId: string,
      configId: string,
    ): Promise<{ operationId: string; kind: string; installationGeneration: string } | null>;
    getAvailabilityRecoveryInTransaction(
      transaction: DurableTransaction,
      shopId: string,
      configId: string,
    ): ReturnType<DurableCore['configs']['getAvailabilityRecovery']>;
    getCurrentPublicationInTransaction(
      transaction: DurableTransaction,
      shopId: string,
      configId: string,
    ): ReturnType<DurableCore['configs']['getCurrentPublication']>;
    setCurrentPublicationPointer(
      transaction: DurableTransaction,
      input: {
        shopId: string;
        configId: string;
        revisionId: string;
        installationGeneration: string;
        sourceDraftVersion: string;
        idempotencyKey: string;
      },
    ): Promise<void>;
  };
  readonly artwork: ArtworkStore;
  readonly merchantPreviews: MerchantPreviewStore;
  readonly tenants: {
    getManagedInstallationState(shopDomain: string): Promise<ManagedInstallationState | null>;
    ensureManagedInstallation(
      transaction: DurableTransaction,
      input: ManagedInstallationInput,
    ): Promise<ManagedInstallationResult>;
    getShop(shopId: string): Promise<ShopRecord | null>;
    getShopByDomain(shopDomain: string): Promise<ShopRecord | null>;
    getUsageInstallationWindow(input: {
      shopId: string;
      installationGeneration: string;
    }): ReturnType<ReturnType<typeof createTenantRepository>['getUsageInstallationWindow']>;
    getCurrentAdminInstallation(shopId: string): Promise<{
      generation: string;
      externalInstallationId: string | null;
      active: boolean;
    } | null>;
    getActiveAuthorizationScope(input: {
      shopId: string;
      installationGeneration: string;
    }): Promise<ActiveAuthorizationScope | null>;
    lockActiveAuthorizationScope(
      transaction: DurableTransaction,
      input: { shopId: string; installationGeneration: string },
    ): Promise<ActiveAuthorizationScope | null>;
    getActiveProviderScope(input: { shopId: string; installationGeneration: string }): Promise<{
      shopId: string;
      shopDomain: string;
      shopifyShopId: string;
      installationGeneration: string;
    } | null>;
    createShop(
      transaction: DurableTransaction,
      input: { shopId: string; shopDomain: string; shopifyShopId?: string; externalInstallationId?: string },
    ): Promise<ShopRecord>;
    startInstallation(
      transaction: DurableTransaction,
      shopId: string,
      externalInstallationId?: string,
    ): Promise<string>;
    deactivateCurrent(
      transaction: DurableTransaction,
      shopId: string,
      expectedGeneration: string,
    ): Promise<'deactivated' | 'already_inactive' | 'stale'>;
  };
  readonly webhooks: {
    withQueueHandoff(
      id: string,
      confirm: (state: WebhookQueueHandoffState) => Promise<WebhookQueueHandoffOutcome>,
    ): Promise<WebhookQueueHandoffOutcome | 'expired'>;
    cleanupExpiredQueueJobs(limit: number, remove: (id: string) => Promise<boolean>): Promise<string[]>;
    eraseExpiredPayloads(limit: number): Promise<WebhookPayloadErasure>;
    unresolvedBacklogCount(): Promise<number>;
    pendingUninstallIds(limit: number): Promise<string[]>;
    selectUninstallRecoveryIds(limit: number): Promise<string[]>;
    receive(input: VerifiedShopifyDelivery): Promise<ShopifyWebhookReceipt>;
    getById(id: string): Promise<ShopifyWebhookState | null>;
    processUninstall(
      id: string,
    ): Promise<
      | 'deactivated'
      | 'already_inactive'
      | 'stale'
      | 'unqualified'
      | 'unverified'
      | 'already_processed'
      | 'unresolved'
      | 'not_found'
      | 'expired'
      | 'exhausted'
    >;
  };
  readonly credentials: {
    /** SELECT-only usable pair; insufficient validity never claims or refreshes. */
    readUsable(
      input: CredentialIdentity & { minimumRemainingMs: number },
    ): Promise<Extract<CredentialAcquire, { kind: 'usable' }> | null>;
    reserveAcquisition(input: AcquisitionIdentity & { claimLeaseMs: number }): Promise<AcquisitionReservation>;
    dispatchAcquisition(input: AcquisitionAttempt): Promise<boolean>;
    completeAcquisition(
      input: AcquisitionAttempt & { pair: ExpiringOfflinePair },
    ): Promise<'installed' | 'stale' | 'inactive'>;
    rejectAcquisition(input: AcquisitionAttempt): Promise<boolean>;
    /** Ends a dispatched attempt's in-flight lease after an unknown outcome; it stays dispatched (unresolved). */
    settleUnresolved(input: AcquisitionAttempt): Promise<void>;
    install(input: CredentialIdentity & { pair: ExpiringOfflinePair }): Promise<string>;
    acquire(
      input: CredentialIdentity & { minimumRemainingMs: number; claimLeaseMs: number },
    ): Promise<CredentialAcquire>;
    replaceClaim(input: ClaimIdentity & { pair: ExpiringOfflinePair }): Promise<'replaced' | 'stale' | 'inactive'>;
    /** With `retryAfterMs`, keeps the claim that long as backoff instead of releasing it (#790). */
    releaseClaim(input: ClaimIdentity & { retryAfterMs?: number }): Promise<boolean>;
    markReauthRequired(input: ClaimIdentity): Promise<boolean>;
    /** A terminal refresh refusal: clears the credential unless the fleet guard holds it (#790). */
    markRefusedReauthRequired(input: ClaimIdentity): Promise<'marked' | 'held' | 'stale' | 'inactive'>;
    /**
     * Expires this version's access token after an Admin 401, at most once per version (#790). A version a
     * forced refresh stored under an hour ago becomes reauth-required or held instead (#912).
     */
    markAccessRejected(
      input: CredentialIdentity & { credentialVersion: string },
    ): Promise<'marked' | 'reauth_required' | 'held' | 'stale' | 'inactive'>;
    /** #962: the Storefront token (sealed on the credential row) and whether its scope is granted. */
    readStorefrontToken(input: CredentialIdentity): Promise<StorefrontTokenRecord | null>;
    /** #962: compare-and-set on the stored envelope; changes no other credential column. */
    replaceStorefrontToken(
      input: CredentialIdentity & { token: string | null; expected: unknown },
    ): Promise<'stored' | 'changed' | 'inactive'>;
    /** #962: leases one token creation for this installation (10 minutes apart, at most 5 a UTC day), if the
     * stored envelope still equals `expected`. */
    claimStorefrontCreation(
      input: CredentialIdentity & { expected: unknown; now: Date },
    ): Promise<'claimed' | 'blocked' | 'changed' | 'inactive'>;
    metadata(input: CredentialIdentity): Promise<
      | {
          shop_id: string;
          installation_generation: string;
          schema_version: number;
          credential_version: string;
          state: 'active' | 'refresh-in-progress' | 'reauth-required' | 'revoked';
          access_expires_at: Date;
          refresh_expires_at: Date;
          scopes: string | null;
          wrapping_key_id: string;
          refresh_claim_until: Date | null;
          forced_refresh_at: Date | null;
        }
      | undefined
    >;
  };
  close(): Promise<void>;
}

/** #1161: a publish request starts steps for at most one minute (web's PUBLICATION_REQUEST_DEADLINE_MS) and records
 * each one, so a publish without a new step for that long has almost certainly stopped. A last slow step can still be
 * running; continuing is safe then too, because activation steps take turns (createProductionActivation). */
const QUIET_PUBLICATION = '1 minute';

/** The caller supplies a dedicated pool; no raw database or executor escapes. */
export function createDurableCore(pool: Pool, options: { credentialKeys?: CredentialKeyRing } = {}): DurableCore {
  const database = createDatabase(pool);
  const active = new WeakMap<DurableTransaction, Transaction<Database>>();
  const resolve = (handle: DurableTransaction): Transaction<Database> => {
    const transaction = active.get(handle);
    if (!transaction) throw new TypeError('Durable transaction is invalid or expired');
    return transaction;
  };
  const commands = new PgCommandRepository();
  const acceptedQuotes = new PgAcceptedQuoteRepository(database);
  const signingKeys = new PgSigningKeyRepository(database);
  const outbox = new PgOutboxRepository(database);
  const configs = createConfigRepository(database);
  const tenants = createTenantRepository(database);
  const webhooks = createShopifyWebhookRepository(database);
  const credentials = createShopCredentialRepository(database, options.credentialKeys);
  const livePrices = createLivePriceRepository(database);
  async function availabilityRecovery(executor: DatabaseExecutor, shopId: string, configId: string) {
    // An owned hold survives reinstall/supersession; never hide it behind the new generation's pointer.
    const rows = await sql<{ operation_id: string; kind: string; installation_generation: string }>`
          SELECT state.operation_id, state.kind, operation.installation_generation::text
          FROM m5_activation_state state JOIN publication_operations operation USING (shop_id, config_id, operation_id)
          WHERE state.shop_id=${shopId} AND state.config_id=${configId}
            AND state.hold IS NOT NULL AND state.kind NOT IN ('RESTORED','RESOLVED','ABANDON_RESTORED') LIMIT 1`.execute(
      executor,
    );
    const row = rows.rows[0];
    return row
      ? { operationId: row.operation_id, kind: row.kind, installationGeneration: row.installation_generation }
      : null;
  }
  async function currentPublication(executor: DatabaseExecutor, shopId: string, configId: string) {
    const pointer = await sql<{
      revision_id: string;
      source_draft_version: string;
      idempotency_key: string;
      mode: 'required' | 'optional';
      operation_id: string | null;
      phase: string | null;
      prior_mode: 'required' | 'optional' | null;
      status: string | null;
      activation_kind: string | null;
      reconciliation_kind: string | null;
      hold_present: boolean | null;
      unprepared_lapsed: boolean;
      quiet: boolean;
    }>`SELECT pointer.revision_id, pointer.source_draft_version::text,
        operation.operation_id IS NULL
          AND clock_timestamp() - pointer.updated_at >= ${UNPREPARED_PUBLICATION_LAPSE}::interval AS unprepared_lapsed,
        clock_timestamp() - greatest(pointer.updated_at, progress.updated_at, activation.updated_at)
          >= ${QUIET_PUBLICATION}::interval AS quiet,
        pointer.idempotency_key, geometry.mode, operation.operation_id,
        progress.phase, progress.prior_mode, operation.status, activation.kind AS activation_kind,
        activation.hold IS NOT NULL AS hold_present,
        CASE WHEN progress.last_observed->'adminReconciliation'->>'version'='m5-admin-reconciliation-v1'
          THEN progress.last_observed->'adminReconciliation'->>'kind' END AS reconciliation_kind
      FROM m5_current_publication_pointer pointer
      JOIN shops shop ON shop.shop_id=pointer.shop_id
        AND shop.current_generation=pointer.installation_generation
      JOIN config_revision_geometry geometry
        ON geometry.shop_id=pointer.shop_id AND geometry.config_id=pointer.config_id
        AND geometry.revision_id=pointer.revision_id
      LEFT JOIN publication_operations operation
        ON operation.shop_id=pointer.shop_id AND operation.config_id=pointer.config_id
        AND operation.operation_id=pointer.revision_id AND operation.revision_id=pointer.revision_id
      LEFT JOIN m4_publication_progress progress
        ON progress.shop_id=operation.shop_id AND progress.config_id=operation.config_id
        AND progress.operation_id=operation.operation_id
      LEFT JOIN m5_activation_state activation
        ON activation.shop_id=operation.shop_id AND activation.config_id=operation.config_id
        AND activation.operation_id=operation.operation_id
      WHERE pointer.shop_id=${shopId} AND pointer.config_id=${configId}`.execute(executor);
    const selected = pointer.rows[0];
    if (selected) {
      if (selected.operation_id && !selected.phase) throw new Error('Publication progress missing');
      return {
        operationId: selected.revision_id,
        revisionId: selected.revision_id,
        phase: selected.phase ?? 'intent',
        sourceDraftVersion: selected.source_draft_version,
        requestKey: selected.idempotency_key,
        mode: selected.mode,
        priorMode: selected.prior_mode,
        status: selected.status ?? 'intent',
        activationKind: selected.activation_kind,
        reconciliationKind: selected.reconciliation_kind,
        holdPresent: selected.hold_present === true,
        unpreparedLapsed: selected.unprepared_lapsed === true,
        quiet: selected.quiet,
      };
    }
    const historical = await sql<{
      operation_id: string;
      revision_id: string;
      phase: string;
      mode: 'required' | 'optional';
      prior_mode: 'required' | 'optional' | null;
      status: string;
      activation_kind: string | null;
      reconciliation_kind: string | null;
      source_draft_version: string | null;
      hold_present: boolean | null;
    }>`SELECT operation.operation_id, operation.revision_id,
        progress.phase, progress.mode, progress.prior_mode, operation.status, activation.kind AS activation_kind,
        activation.hold IS NOT NULL AS hold_present,
        CASE WHEN progress.last_observed->'adminReconciliation'->>'version'='m5-admin-reconciliation-v1'
          THEN progress.last_observed->'adminReconciliation'->>'kind' END AS reconciliation_kind,
        presentation.source_draft_version::text
      FROM publication_operations operation
      JOIN m4_publication_progress progress
        ON progress.shop_id=operation.shop_id AND progress.config_id=operation.config_id
        AND progress.operation_id=operation.operation_id
      LEFT JOIN config_revision_presentation presentation
        ON presentation.shop_id=operation.shop_id AND presentation.config_id=operation.config_id
        AND presentation.revision_id=operation.revision_id
      LEFT JOIN m5_activation_state activation
        ON activation.shop_id=operation.shop_id AND activation.config_id=operation.config_id
        AND activation.operation_id=operation.operation_id
      WHERE operation.shop_id=${shopId} AND operation.config_id=${configId}
        AND operation.installation_generation=(
          SELECT current_generation FROM shops WHERE shop_id=${shopId})
      AND (operation.availability_resolved_at IS NULL OR operation.status='activated')
      ORDER BY operation.operation_sequence DESC LIMIT 1`.execute(executor);
    const row = historical.rows[0];
    return row
      ? {
          operationId: row.operation_id,
          revisionId: row.revision_id,
          phase: row.phase,
          sourceDraftVersion: row.source_draft_version,
          requestKey: null,
          mode: row.mode,
          priorMode: row.prior_mode,
          status: row.status,
          activationKind: row.activation_kind,
          reconciliationKind: row.reconciliation_kind,
          holdPresent: row.hold_present === true,
        }
      : null;
  }
  async function publicationAbandonment(executor: DatabaseExecutor, shopId: string, configId: string) {
    const rows = await sql<{
      operation_id: string;
      revision_id: string;
      kind: 'ABANDON_CLAIMED' | 'ABANDON_RESTORED';
      status: string;
      mode: 'required' | 'optional';
      source_draft_version: string | null;
      request_key: string | null;
    }>`SELECT o.operation_id, o.revision_id, a.kind, o.status, progress.mode, presentation.source_draft_version::text,
        (SELECT r.idempotency_key FROM idempotency_records r WHERE r.shop_id=o.shop_id
          AND r.namespace='m5-publish-config' AND r.status='completed'
          AND r.result_ref IN (o.revision_id||':required', o.revision_id||':optional') LIMIT 1) AS request_key
      FROM product_configs c JOIN shops s ON s.shop_id=c.shop_id
      JOIN publication_operations o ON o.shop_id=c.shop_id AND o.config_id=c.config_id
        AND o.operation_sequence=c.publication_sequence AND o.installation_generation=s.current_generation
      JOIN m5_activation_state a ON a.shop_id=o.shop_id AND a.config_id=o.config_id AND a.operation_id=o.operation_id
      JOIN m4_publication_progress progress ON progress.shop_id=o.shop_id AND progress.config_id=o.config_id
        AND progress.operation_id=o.operation_id
      LEFT JOIN config_revision_presentation presentation ON presentation.shop_id=o.shop_id
        AND presentation.config_id=o.config_id AND presentation.revision_id=o.revision_id
      WHERE c.shop_id=${shopId} AND c.config_id=${configId} AND a.kind IN ('ABANDON_CLAIMED','ABANDON_RESTORED')`.execute(
      executor,
    );
    const row = rows.rows[0];
    return row
      ? {
          operationId: row.operation_id,
          revisionId: row.revision_id,
          kind: row.kind,
          status: row.status,
          mode: row.mode,
          sourceDraftVersion: row.source_draft_version,
          requestKey: row.request_key,
        }
      : null;
  }
  return {
    methodCatalog: {
      listConfigurations: (tx, shopId) => createMethodCatalogRepository(resolve(tx)).listConfigurations(shopId),
      saveConfiguration: (tx, shopId, value, version, currency) =>
        createMethodCatalogRepository(resolve(tx)).saveConfiguration(shopId, value, version, currency),
      list: (tx, shopId) => createMethodCatalogRepository(resolve(tx)).list(shopId),
      create: (tx, shopId, id, name) => createMethodCatalogRepository(resolve(tx)).create(shopId, id, name),
      rename: (tx, shopId, id, version, name) =>
        createMethodCatalogRepository(resolve(tx)).rename(shopId, id, version, name),
      delete: (tx, shopId, id, version) => createMethodCatalogRepository(resolve(tx)).delete(shopId, id, version),
    },
    preferences: {
      readWording: (tx, scope) => createMerchantPreferencesRepository(resolve(tx)).readWording(scope),
      read: (tx, shopId, shop, authority) =>
        createMerchantPreferencesRepository(resolve(tx)).read(shopId, shop, authority),
      save: (tx, shopId, shop, command) => createMerchantPreferencesRepository(resolve(tx)).save(shopId, shop, command),
    },
    includedProducts: {
      read: (scope, places) => createIncludedProductsRepository(database).read(scope, places),
      upcoming: (scope, places) => createIncludedProductsRepository(database).upcoming(scope, places),
      published: (shopId) => createIncludedProductsRepository(database).published(shopId),
      take: (tx, scope, places, productId, gone) => takeIncludedPlace(resolve(tx), scope, places, productId, gone),
      choose: (tx, scope, places, productIds, version) =>
        chooseIncludedProducts(resolve(tx), scope, places, productIds, version),
    },
    customerPrivacy: createCustomerPrivacyRepository(database),
    productPresence: createProductPresenceRepository(database),
    livePrices: {
      ...livePrices,
      save: (tx, ...input) => livePrices.save(resolve(tx), ...input),
      saveDrafts: (tx, ...input) => livePrices.saveDrafts(resolve(tx), ...input),
    },
    leftoverProductFields: {
      ...createLeftoverProductFieldsRepository(database),
      fencedUntil: (tx, shopId, productNumber) => leftoverFieldsFencedUntil(resolve(tx), shopId, productNumber),
    },
    purchases: createPurchaseRepository(database),
    customerArtwork: createCustomerArtworkRepository(database),
    usageLedger: createUsageLedgerRepository(database),
    usageDeliveryIntents: createUsageDeliveryIntentRepository(database),
    artwork: createArtworkRepository(pool, database),
    merchantPreviews: createMerchantPreviewRepository(pool),
    buyers: createBuyerRepository(database),
    renewalQuotes: new PgQuoteRenewalRepository(database),
    trustedReleaseRecords: createTrustedReleaseReader(database),
    signingKeys,
    productionPublications: {
      create: ({ appId, remote }) => {
        // First publication and mode changes use productionActivations' durable owned hold.
        // Extra runtime properties cannot supply admission to this fail-closed facade.
        const publication = new PgProductionPublication(database, remote, appId);
        return {
          prepare: publication.prepare.bind(publication),
          advance: publication.advance.bind(publication),
        };
      },
    },
    productionActivations: { create: (options) => createProductionActivation(database, options) },
    publicationAbandonment: { create: (options) => createPublicationAbandonment(database, options) },
    publicationHoldOperator: { create: (options) => createPublicationHoldOperator(database, options) },
    acceptedQuotes: {
      getEffective: (shopId, productId) => acceptedQuotes.getEffective(shopId, productId),
      findCompleted: (input) => acceptedQuotes.findCompleted<AcceptedQuoteResult>(input),
      resolveBuyerAcceptance: (input) => acceptedQuotes.resolveBuyerAcceptance<AcceptedQuoteResult>(input),
      accept: async (input, commit) => {
        try {
          return await acceptedQuotes.accept<AcceptedQuoteResult>(input, commit);
        } catch (error) {
          // Only this repository fence rejection warrants checking terminal evidence.
          if (!input.buyerCommand || !(error instanceof Error) || error.message !== 'buyer acceptance declined')
            throw error;
          const resolution = await acceptedQuotes.resolveBuyerAcceptance<AcceptedQuoteResult>({
            ...input,
            buyerCommand: input.buyerCommand,
          });
          if (resolution.outcome === 'accepted') return resolution.result;
          throw new BuyerAcceptanceDeclinedError();
        }
      },
    },
    transactions: {
      run: (work) =>
        database.transaction().execute(async (transaction) => {
          const handle: DurableTransaction = Object.freeze({ [transactionBrand]: true });
          active.set(handle, transaction);
          try {
            return await work(handle);
          } finally {
            active.delete(handle);
          }
        }),
    },
    commands: {
      reserve: async (handle, identity) => commands.reserve(resolve(handle), identity),
      complete: async (handle, identity, resultRef) => commands.complete(resolve(handle), identity, resultRef),
      lookup: async (identity) => {
        const row = await database
          .selectFrom('idempotency_records')
          .select(['request_digest', 'status', 'result_ref'])
          .where('shop_id', '=', identity.shopId)
          .where('namespace', '=', identity.namespace)
          .where('idempotency_key', '=', identity.key)
          .executeTakeFirst();
        return row ? { requestDigest: row.request_digest, status: row.status, resultRef: row.result_ref } : null;
      },
    },
    outbox: {
      add: async (handle, event) => outbox.add(resolve(handle), event),
      claim: (shopId, now, owner, until, limit) => outbox.claim(shopId, now, owner, until, limit),
      acknowledge: (shopId, id, owner, attempt) => outbox.acknowledge(shopId, id, owner, attempt),
      eraseExpiredPayloads: (limit) => outbox.eraseExpiredPayloads(limit),
    },
    configs: {
      listSelectedForMethod: (tx, shopId, methodId, lock = false) =>
        createConfigRepositoryInternal(resolve(tx)).listSelectedForMethod(shopId, methodId, lock),
      summaries: (shopId, productIds) => readConfigSummaries(database, shopId, productIds),
      listProducts: (shopId, input) => listConfiguredProducts(database, shopId, input),
      hasPublished: (shopId) => hasPublishedConfig(database, shopId),
      firstPublishedAt: (shopId) => firstPublishedAt(database, shopId),
      inEffect: async (shopId, configId, handle) =>
        isConfigInEffect(handle ? resolve(handle) : database, shopId, configId),
      isShopifyDeleted: (shopId, productNumber) => isShopifyProductDeleted(database, shopId, productNumber),
      markShopifyDeleted: async (handle, shopId, productNumber) =>
        markShopifyProductDeleted(resolve(handle), shopId, productNumber),
      createConfig: async (handle, input) => createConfigRepository(resolve(handle)).createConfig(input),
      getConfig: (shopId, configId) => configs.getConfig(shopId, configId),
      getConfigInTransaction: async (handle, shopId, configId) =>
        createConfigRepository(resolve(handle)).getConfig(shopId, configId),
      getConfigForUpdate: async (handle, shopId, configId) =>
        createConfigRepositoryInternal(resolve(handle)).getConfigForUpdate(shopId, configId),
      getByProduct: (shopId, productId) => configs.getByProduct(shopId, productId),
      getByProductForUpdate: async (handle, shopId, productId) =>
        createConfigRepositoryInternal(resolve(handle)).getByProductForUpdate(shopId, productId),
      updateDraft: async (handle, input) => createConfigRepository(resolve(handle)).updateDraft(input),
      getRevision: (shopId, revisionId) => configs.getRevision(shopId, revisionId),
      getValidatedPublishedRevision: (shopId, revisionId) => configs.getValidatedPublishedRevision(shopId, revisionId),
      createValidatedRevision: async (handle, input) => {
        if (
          input.geometry.version !== 'm5-geometry-v1' ||
          !input.createdByRef ||
          !/^[1-9][0-9]*$/.test(input.sourceDraftVersion) ||
          !/^[1-9][0-9]*$/.test(input.sourceInstallationGeneration) ||
          (input.mode !== 'required' && input.mode !== 'optional')
        )
          throw new Error('Revision geometry, mode and actor required');
        const tx = resolve(handle);
        const revision = await createConfigRepositoryInternal(tx).createRevision({
          shopId: input.shopId,
          configId: input.configId,
          revisionId: input.revisionId,
          schemaVersion: 'm2-published-config-v1',
          publishedValue: input.publishedValue,
          createdByRef: input.createdByRef,
        });
        validateGeometryBridge(
          input.geometry.value as GeometryV1,
          revision.publishedValue as Parameters<typeof validateGeometryBridge>[1],
        );
        const presentation = MerchantPresentationSchema.parse(input.presentation);
        const published = revision.publishedValue as {
          methods: { id: string }[];
          placements: { id: string }[];
          productionOptions: { id: string; allowedValueIds: string[] }[];
          pricingRules: { id: string }[];
        };
        const geometry = input.geometry.value as GeometryV1;
        const references = {
          methods: published.methods.map((item) => item.id),
          placements: published.placements.map((item) => item.id),
          steps: geometry.steps.map((item) => item.id),
          views: geometry.views.map((item) => item.id),
          options: published.productionOptions.map((item) => item.id),
          prices: published.pricingRules.map((item) => item.id),
        };
        for (const kind of Object.keys(references) as (keyof typeof references)[])
          if (Object.keys(presentation.labels[kind] ?? {}).some((id) => !references[kind].includes(id)))
            throw new Error('Presentation label references an unknown choice');
        for (const [optionId, valueLabels] of Object.entries(presentation.labels.values ?? {})) {
          const option = published.productionOptions.find((item) => item.id === optionId);
          if (!option || Object.keys(valueLabels).some((id) => !option.allowedValueIds.includes(id)))
            throw new Error('Presentation value label references an unknown choice');
        }
        await sql`INSERT INTO config_revision_geometry
          (shop_id, config_id, revision_id, schema_version, mode, geometry_value, content_hash)
          VALUES (${input.shopId}, ${input.configId}, ${input.revisionId}, ${input.geometry.version}, ${input.mode},
            ${JSON.stringify(input.geometry.value)}::jsonb, ${sha256CanonicalJson(input.geometry.value)})`.execute(tx);
        await sql`INSERT INTO config_revision_presentation
          (shop_id, config_id, revision_id, schema_version, presentation_value, content_hash,
            source_draft_version, source_installation_generation)
          VALUES (${input.shopId}, ${input.configId}, ${input.revisionId}, ${presentation.version},
            ${JSON.stringify(presentation)}::jsonb, ${sha256CanonicalJson(presentation)},
            ${input.sourceDraftVersion}::bigint, ${input.sourceInstallationGeneration}::bigint)`.execute(tx);
        const previewAssets = input.previewAssets ?? [];
        const imageIds = new Set(
          geometry.views.flatMap((view) => [
            ...(view.image ? [view.image.revisionId] : []),
            ...view.variantImages.map((item) => item.image.revisionId),
          ]),
        );
        if (
          previewAssets.length > imageIds.size ||
          new Set(previewAssets.map((item) => item.imageRevisionId)).size !== previewAssets.length ||
          previewAssets.some((item) => !imageIds.has(item.imageRevisionId))
        )
          throw new Error('Invalid preview asset geometry reference');
        for (const preview of [...previewAssets].sort((a, b) => a.assetId.localeCompare(b.assetId))) {
          await sql`INSERT INTO config_revision_preview_assets
            (shop_id,config_id,revision_id,installation_generation,product_id,image_revision_id,asset_id)
            SELECT ${input.shopId},${input.configId},${input.revisionId},${input.sourceInstallationGeneration}::bigint,
              c.external_product_id,${preview.imageRevisionId},${preview.assetId}::uuid FROM product_configs c
            WHERE c.shop_id=${input.shopId} AND c.config_id=${input.configId}`.execute(tx);
        }
        return revision;
      },
      getRevisionGeometry: async (shopId, revisionId) => {
        const rows = await sql<{
          schema_version: string;
          mode: 'required' | 'optional';
          geometry_value: unknown;
          content_hash: string;
        }>`
          SELECT schema_version, mode, geometry_value, content_hash FROM config_revision_geometry
          WHERE shop_id=${shopId} AND revision_id=${revisionId}`.execute(database);
        const row = rows.rows[0];
        if (!row) return null;
        if (sha256CanonicalJson(row.geometry_value) !== row.content_hash)
          throw new Error('Revision geometry hash mismatch');
        if (row.schema_version !== 'm5-geometry-v1') throw new Error('Unsupported revision geometry version');
        validateGeometry(row.geometry_value as GeometryV1);
        const revision = await configs.getValidatedPublishedRevision(shopId, revisionId);
        if (!revision) throw new Error('Revision geometry lacks published revision');
        validateGeometryBridge(
          row.geometry_value as GeometryV1,
          revision.publishedValue as Parameters<typeof validateGeometryBridge>[1],
        );
        return {
          version: row.schema_version,
          value: row.geometry_value,
          contentHash: row.content_hash,
          mode: row.mode,
        };
      },
      getRevisionPresentation: async (shopId, revisionId) => {
        const rows = await sql<{ schema_version: string; presentation_value: unknown; content_hash: string }>`
          SELECT schema_version, presentation_value, content_hash FROM config_revision_presentation
          WHERE shop_id=${shopId} AND revision_id=${revisionId}`.execute(database);
        const row = rows.rows[0];
        if (!row) return null;
        if (
          row.schema_version !== 'm5-presentation-v1' ||
          sha256CanonicalJson(row.presentation_value) !== row.content_hash
        )
          throw new Error('Revision presentation mismatch');
        return MerchantPresentationSchema.parse(row.presentation_value);
      },
      getRevisionSourceScope: async (shopId, revisionId) => {
        const rows = await sql<{ draft_version: string; installation_generation: string }>`
          SELECT source_draft_version::text AS draft_version,
            source_installation_generation::text AS installation_generation
          FROM config_revision_presentation
          WHERE shop_id=${shopId} AND revision_id=${revisionId}
            AND source_draft_version IS NOT NULL AND source_installation_generation IS NOT NULL`.execute(database);
        return rows.rows[0]
          ? { draftVersion: rows.rows[0].draft_version, installationGeneration: rows.rows[0].installation_generation }
          : null;
      },
      getAvailabilityRecovery: (shopId, configId) => availabilityRecovery(database, shopId, configId),
      getAvailabilityRecoveryInTransaction: (handle, shopId, configId) =>
        availabilityRecovery(resolve(handle), shopId, configId),
      getCurrentPublication: (shopId, configId) => currentPublication(database, shopId, configId),
      getPublicationAbandonment: (shopId, configId) => publicationAbandonment(database, shopId, configId),
      getCurrentPublicationInTransaction: async (handle, shopId, configId) =>
        currentPublication(resolve(handle), shopId, configId),
      setCurrentPublicationPointer: async (handle, input) => {
        await sql`INSERT INTO m5_current_publication_pointer
          (shop_id, config_id, revision_id, installation_generation, source_draft_version, idempotency_key)
          VALUES (${input.shopId}, ${input.configId}, ${input.revisionId},
            ${input.installationGeneration}::bigint, ${input.sourceDraftVersion}::bigint, ${input.idempotencyKey})
          ON CONFLICT (shop_id, config_id) DO UPDATE SET
            revision_id=EXCLUDED.revision_id,
            installation_generation=EXCLUDED.installation_generation,
            source_draft_version=EXCLUDED.source_draft_version,
            idempotency_key=EXCLUDED.idempotency_key,
            updated_at=now()`.execute(resolve(handle));
      },
    },
    tenants: {
      getManagedInstallationState: (shopDomain) => tenants.getManagedInstallationState(shopDomain),
      ensureManagedInstallation: (handle, input) => tenants.ensureManagedInstallation(resolve(handle), input),
      getShop: (shopId) => tenants.getShop(shopId),
      getShopByDomain: (shopDomain) => tenants.getShopByDomain(shopDomain),
      getUsageInstallationWindow: (input) => tenants.getUsageInstallationWindow(input),
      getCurrentAdminInstallation: (shopId) => tenants.getCurrentAdminInstallation(shopId),
      getActiveAuthorizationScope: (input) => tenants.getActiveAuthorizationScope(input),
      lockActiveAuthorizationScope: (handle, input) =>
        createTenantRepository(resolve(handle)).lockActiveAuthorizationScope(input),
      getActiveProviderScope: (input) => tenants.getActiveProviderScope(input),
      createShop: async (handle, input) => tenants.createShop(resolve(handle), input),
      startInstallation: async (handle, shopId, externalId) =>
        tenants.startInstallation(resolve(handle), shopId, externalId),
      deactivateCurrent: async (handle, shopId, generation) =>
        tenants.deactivateCurrent(resolve(handle), shopId, generation),
    },
    webhooks,
    uninstallLifecycle: createUninstallLifecycleRepository(database),
    uninstallPrivacy: createUninstallPrivacyRepository(database),
    credentials,
    close: () => database.destroy(),
  };
}
