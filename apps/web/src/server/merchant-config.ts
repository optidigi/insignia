import { randomUUID } from 'node:crypto';
import {
  type ActivationAdvanceOptions,
  type ActivationIdentity,
  type ActivationResult,
  type ArtworkInspection,
  executeCommand,
  newOutboxEvent,
} from '@insignia/application';
import { currencyExponent } from '@insignia/cart-authorization';
import { type MerchantDraft, MerchantDraftSchema, PublishedConfigSchema } from '@insignia/contracts';
import type { DurableTransaction } from '@insignia/database';
import {
  CONFIG_DRAFT_STORAGE_VERSION,
  type DurableCore,
  PublicationAnchorConflictError,
  sha256CanonicalJson,
} from '@insignia/database';
import { parseSignedMinor, validateLeanConfig, validatePublishedConfig } from '@insignia/domain';
import type { CatalogProductIdentity } from '@insignia/shopify';
import { GEOMETRY_VERSION, type GeometryV1, validateGeometryBridge } from '@insignia/visualizer/geometry';
import type { ConfigRejectionCode, PublicationProblem, PublishEligibilityCode } from '../shared/config-rejection.ts';
import { projectActivationPublicationState } from './admin/activation-state.ts';
import { configStage } from './admin/config-timing.ts';
import type { AdminActor as Actor, CatalogProduct } from './admin/contracts.js';
import { FREE_PRODUCT_TAKEN_REASON } from './admin/publication-features.ts';
import { publicationStage } from './admin/publication-timing.ts';
import {
  reconcileIncomingSelectedSetup,
  SelectedMethodBindingContinuityError,
  selectedMethodPublicationIsCurrent,
} from './selected-method-reconciliation.ts';
import {
  SelectedEditPermissionError,
  SelectedSetupAuthorityError,
  SelectedSetupValidationError,
  selectedProductDraft,
  selectedPublicationProblems,
} from './selected-product.ts';
import { readLiveVersion } from './take-off-customization.ts';

type Outcome =
  | {
      kind: 'created';
      configId: string;
      /** #713: the created draft, its version and installation; absent on a replay of an older receipt. */
      draftVersion?: string;
      installationGeneration?: string;
      draft?: MerchantDraft;
    }
  | { kind: 'saved'; draftVersion: string }
  | { kind: 'accepted'; state: ReturnType<typeof projectActivationPublicationState>; revisionId: string }
  | { kind: 'resend'; revisionId?: string; minimumValidityMs: number; message: string }
  | {
      kind: 'conflict';
      noEffect?: true;
      message: string;
    }
  | {
      kind: 'invalid';
      code: ConfigRejectionCode;
      noEffect?: true;
      message: string;
      /** STORE_PREPARING only: when a publish can turn the store's Function blocking on (ISO 8601). */
      readyAt?: string;
      validationIssues?: ({ path: string; message: string } & Partial<PublicationProblem>)[];
    };
export type Eligibility = {
  allowed: boolean;
  reason: string | null;
  singleProduct?: boolean;
  /** Free only: the chosen product number Shopify no longer has, which this publish may replace (#945). */
  staleFreeProduct?: string;
  /** The refusal's code; omitted means the generic plan refusal. */
  code?: Extract<PublishEligibilityCode, 'PLAN_FEATURE_REQUIRED' | 'LOGO_LATER_PLAN_REQUIRED' | 'FREE_PRODUCT_TAKEN'>;
  /** FREE_PRODUCT_TAKEN only: the title of the product holding Free, when its read gave one. */
  freeProductTitle?: string;
};
/** #656 O3: preview sources of one exact publish command (each image's bytes and inspection), read with no
 * effect while the publish's gates are still being checked: at most capture's first group of images. An image
 * left out is read by capture itself. */
export type PublicationPreviewSources = {
  shopId: string;
  installationGeneration: string;
  productId: string;
  configId: string;
  draftVersion: string;
  idempotencyKey: string;
  /** Hands over one image's source and forgets it. Settles, never rejects; null when it was not read ahead,
   * failed, found nothing, was already taken or was discarded. */
  take(imageRevisionId: string): Promise<{ bytes: Uint8Array; inspection: ArtworkInspection } | null>;
  /** How many sources are still held. */
  held(): number;
  /** Aborts what is still running (image reads; no inspection starts) and forgets every source not taken. */
  discard(): void;
  /** Settles once nothing started is still running. Holds no bytes. */
  settled: Promise<void>;
};
/** The Partner subscription read a plan decision was made on. */
type SubscriptionRead = NonNullable<Awaited<PublishReadAhead['eligibility']>>;
/** #656 O3: a publish request's reads that have no effect, started alongside its fresh staff exchange
 * (`readAhead`). `publish` uses them only for the same shop, installation, product, config and draft version,
 * after that exchange has confirmed the staff member, and only once the gates they feed have passed. */
export type PublishReadAhead = {
  actor: Pick<Actor, 'shopId' | 'tenantShopId' | 'installationGeneration'>;
  productId: string;
  configId: string;
  draftVersion: string;
  /** The Partner subscription read (`readEligibility`) and when it started; null when it failed, and publish
   * reads again. The request's pre-command decision uses it, then (#656 O4) the post-command decisions of the
   * command that decision admitted, within PUBLICATION_ELIGIBILITY_REUSE_MS of its start. */
  eligibility: Promise<{
    decide: (draft: MerchantDraft, productId: string) => Promise<Eligibility>;
    startedAt: number;
  } | null>;
  /** Null when nothing was read ahead. */
  previews: Promise<PublicationPreviewSources | null>;
  /** Stops the preview reads and forgets their sources: the request will not capture them. */
  abort(): void;
  /** Settles once every read above has: nothing it started is still running. Holds no bytes. */
  settled: Promise<void>;
};
/** A started read whose failure is observed only when, and if, the caller decides it needs the value. */
function settle<T>(read: Promise<T>): () => Promise<T> {
  const settled = read.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return async () => {
    const result = await settled;
    if ('error' in result) throw result.error;
    return result.value;
  };
}
type Publication = Pick<ReturnType<DurableCore['productionPublications']['create']>, 'prepare' | 'advance'>;
/** Within one publish request, an allowed subscription check for the same draft is reused for this
 * long instead of being read again before every publication step (#436). */
const PUBLICATION_ELIGIBILITY_REUSE_MS = 30_000;
/** #468, as changed by the owner decision of 25 Nov 2026: a publish starts a step (preview capture,
 * preparation plus the durable command, or one publication or activation advance) only while the
 * request's authority has at least this long left; otherwise it stops between persisted steps and
 * answers `resend`. That authority is no longer the App Bridge session token (60 s, not refreshable
 * early): a request that authenticated with a valid token and a fresh online staff exchange runs to
 * PUBLICATION_REQUEST_DEADLINE_MS after it was accepted, bounded by that online grant (auth.ts). The
 * largest advance is 13 serial Admin calls (publication-latency test; bounded there at 15), about
 * 7.5 s at 0.5 s a call, and a stale release record adds a ~6 s collection before it. */
export const PUBLICATION_STEP_MARGIN_MS = 15_000;
/** Owner decision (25 Nov 2026): a publish's steps run at most this long after its request was
 * accepted, whatever its session token's remaining life; no step starts within
 * PUBLICATION_STEP_MARGIN_MS of it. */
export const PUBLICATION_REQUEST_DEADLINE_MS = 60_000;
/** Session-token validity the client waits for before it re-sends: more than the margin, so the
 * next request has room for at least one step (App Bridge then hands out a new 60 s token). */
export const PUBLICATION_RESEND_VALIDITY_MS = 30_000;
/** `resend` when the request's authority is too short for another publication step. */
function resendWhenSessionEnds(actor: Actor, revisionId?: string): Extract<Outcome, { kind: 'resend' }> | null {
  return actor.expiresAtMs - Date.now() < PUBLICATION_STEP_MARGIN_MS ? resendOutcome(revisionId) : null;
}
export function resendOutcome(revisionId?: string): Extract<Outcome, { kind: 'resend' }> {
  return {
    kind: 'resend',
    ...(revisionId ? { revisionId } : {}),
    minimumValidityMs: PUBLICATION_RESEND_VALIDITY_MS,
    message: 'Publication is still in progress. Send it again with a new session.',
  };
}
const targetOccupied = (error: unknown) =>
  !!error &&
  typeof error === 'object' &&
  (error as { code?: string; constraint?: string }).code === '23505' &&
  (error as { constraint?: string }).constraint === 'product_configs_shop_id_external_product_id_key';

/** A committed publish request whose operation was never prepared wrote nothing to Shopify and took
 * no hold. Its request prepares within seconds of the command (a #468 resend within a session), so
 * one still unprepared after the database's bound (`unpreparedLapsed`, 10 minutes by the database
 * clock alone) has stopped: it is abandoned (shown as ABANDONED_RESTORED, its key no longer resumes
 * it) and the next publish supersedes it. Without this, losing the original request's key (a closed
 * tab, another device) would leave the product unpublishable. */
type CurrentPublication = Awaited<ReturnType<DurableCore['configs']['getCurrentPublication']>>;
const unpreparedAbandoned = (progress: CurrentPublication) => progress?.unpreparedLapsed === true;

/** Its cart transform skips them, and a required product couldn't be bought plain either. */
const GIFT_CARD_UNSUPPORTED = 'Shopify does not support customizing gift cards.';

function publicationSettled(progress: CurrentPublication) {
  return (
    !progress ||
    unpreparedAbandoned(progress) ||
    (progress.phase === 'active' &&
      progress.reconciliationKind !== 'OPERATOR_HOLD' &&
      (progress.activationKind === null || progress.activationKind === 'RESTORED'))
  );
}

/** The draft a new configuration starts with. */
function initialDraft(shopCurrency: string): MerchantDraft {
  return {
    version: 'm5-merchant-draft-v1',
    mode: 'required',
    shopCurrency,
    methods: [],
    placements: [],
    productionOptions: [],
    pricingRules: [],
    geometry: {
      version: GEOMETRY_VERSION,
      views: [{ id: 'front', variantImages: [], placements: [] }],
      steps: [],
    },
  };
}
/** #713: a create receipt records the version and currency its own transaction created, so the outcome, and
 * every replay of it, carries the draft to save next without an editor read. Receipts from before this keep
 * the bare config id and answer with the id alone. */
const CREATED_RECEIPT = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([0-9]+):([A-Z]{3})$/;
function createdReceipt(configId: string, draftVersion: string, shopCurrency: string): string {
  const receipt = `${configId}:${draftVersion}:${shopCurrency}`;
  return CREATED_RECEIPT.test(receipt) ? receipt : configId;
}
function createdOutcome(resultRef: string, actor: Actor): Extract<Outcome, { kind: 'created' }> {
  const match = CREATED_RECEIPT.exec(resultRef);
  if (!match) return { kind: 'created', configId: resultRef };
  const [, configId = '', draftVersion = '', shopCurrency = ''] = match;
  return {
    kind: 'created',
    configId,
    draftVersion,
    installationGeneration: actor.installationGeneration,
    draft: initialDraft(shopCurrency),
  };
}
/** The product is missing from the current shop (the route answers 404). */
export class ConfigProductNotFoundError extends Error {
  constructor() {
    super('Product does not belong to current shop');
  }
}
function ownProduct(found: CatalogProduct | null, gid: string): CatalogProduct {
  if (!found || found.id !== gid) throw new ConfigProductNotFoundError();
  return found;
}
function productNumber(gid: string): string {
  const match = /^gid:\/\/shopify\/Product\/([1-9][0-9]*)$/.exec(gid);
  if (!match?.[1]) throw new Error('Invalid Shopify product ID');
  return match[1];
}
function draftPublished(draft: MerchantDraft, actor: Actor, productId: string, revisionId: string) {
  return {
    version: 'm2-published-config-v1' as const,
    shopId: actor.tenantShopId,
    productId: productNumber(productId),
    revisionId,
    revisionContentHash: '0'.repeat(64),
    shopCurrency: draft.shopCurrency,
    methods: draft.methods,
    placements: draft.placements,
    productionOptions: draft.productionOptions,
    pricingRules: draft.pricingRules,
  };
}
/** Nothing was recorded: the product's old fields are being removed, and this publication can follow at `until`. */
class ProductFieldsFencedError extends Error {
  readonly until: Date;
  constructor(until: Date) {
    super('Old product fields are being removed');
    this.until = until;
  }
}
class DraftValidationError extends Error {
  readonly path: string;
  readonly code: ConfigRejectionCode;
  constructor(path: string, message: string, code: ConfigRejectionCode) {
    super(message);
    this.path = path;
    this.code = code;
  }
}
function invalidDraft(error: unknown): Outcome {
  return {
    kind: 'invalid',
    code: error instanceof DraftValidationError ? error.code : 'DRAFT_INVALID',
    noEffect: true,
    message: 'Review the configuration validation errors before saving or publishing.',
    validationIssues:
      error instanceof DraftValidationError
        ? [{ path: error.path, message: error.message }]
        : [{ path: 'configuration', message: 'Configuration choices, references or labels are invalid.' }],
  };
}
function validatedDraft(
  value: unknown,
  actor: Actor,
  productId: string,
  lean = true,
): MerchantDraft & { geometry: GeometryV1 } {
  const parsed = MerchantDraftSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path =
      issue?.path
        .map((part) => String(part))
        .filter((part) => /^[A-Za-z0-9_]+$/.test(part))
        .join('.') ?? 'configuration';
    throw new DraftValidationError(
      path || 'configuration',
      'This field does not satisfy the configuration contract.',
      'DRAFT_SCHEMA_INVALID',
    );
  }
  let draft = parsed.data;
  if (draft.selectedSetup) {
    if (draft.selectedSetup.product.id.replace(/^gid:\/\/shopify\/Product\//, '') !== productNumber(productId))
      throw new DraftValidationError(
        'selectedSetup.product.id',
        'Product identity changed. Reload the editor.',
        'PRODUCT_IDENTITY_CHANGED',
      );
    try {
      draft = selectedProductDraft(draft.selectedSetup, draft);
    } catch (error) {
      if (error instanceof SelectedSetupValidationError)
        throw new DraftValidationError('selectedSetup.product', error.message, error.code);
      throw error;
    }
  }
  const geometry = draft.geometry as GeometryV1;
  // Check every configured amount, including unselected tiers and overrides.
  // M2 still owns signed-role, range and final allocation semantics; never round
  // a lexical amount to make it fit a currency's precision.
  const shopExponent = currencyExponent(draft.shopCurrency);
  if (shopExponent === undefined) throw new Error('Unsupported shop currency');
  for (const [index, rule] of draft.pricingRules.entries()) {
    const amounts = rule.rate.kind === 'fixed' ? [rule.rate.amount] : rule.rate.tiers.map((tier) => tier.amount);
    try {
      for (const amount of amounts) {
        parseSignedMinor(amount.shopDecimal, shopExponent);
        for (const override of amount.presentmentOverrides) {
          const exponent = currencyExponent(override.currency);
          if (exponent === undefined) throw new Error('Unsupported presentment currency');
          parseSignedMinor(override.decimal, exponent);
        }
      }
    } catch {
      throw new DraftValidationError(
        `pricingRules.${index}.rate`,
        'Review amount precision and supported currencies; amounts are never rounded.',
        'PRICE_AMOUNT_INVALID',
      );
    }
  }
  let published: ReturnType<typeof validatePublishedConfig>;
  try {
    published = validatePublishedConfig(PublishedConfigSchema.parse(draftPublished(draft, actor, productId, 'draft')));
  } catch {
    throw new DraftValidationError(
      'configuration',
      'Configuration choices or references are invalid.',
      'CONFIG_POLICY_INVALID',
    );
  }
  if (lean) {
    try {
      validateLeanConfig(published);
    } catch {
      throw new DraftValidationError(
        'pricingRules',
        'Lean prices need final nonnegative per-garment method, placement and size amounts in shop currency.',
        'LEAN_PRICING_INVALID',
      );
    }
  }
  try {
    validateGeometryBridge(geometry, published);
  } catch {
    throw new DraftValidationError(
      'geometry',
      'Review placement bounds and view, variant and step references.',
      'GEOMETRY_INVALID',
    );
  }
  const references = [
    ['methods', draft.methods.map((item) => item.id)],
    ['placements', draft.placements.map((item) => item.id)],
    ['steps', geometry.steps.map((item) => item.id)],
    ['views', geometry.views.map((item) => item.id)],
    ['options', draft.productionOptions.map((item) => item.id)],
    ['prices', draft.pricingRules.map((item) => item.id)],
  ] as const;
  for (const [kind, ids] of references)
    if (Object.keys(draft.labels?.[kind] ?? {}).some((id) => !ids.includes(id)))
      throw new DraftValidationError(
        'labels.' + kind,
        'A label references an unknown configuration choice.',
        'LABEL_REFERENCE_INVALID',
      );
  for (const [optionId, valueLabels] of Object.entries(draft.labels?.values ?? {})) {
    const option = draft.productionOptions.find((item) => item.id === optionId);
    if (!option || Object.keys(valueLabels).some((id) => !option.allowedValueIds.includes(id)))
      throw new DraftValidationError(
        'labels.values',
        'A label references an unknown option choice.',
        'LABEL_REFERENCE_INVALID',
      );
  }
  return { ...draft, geometry };
}
/** One Publish request, as its route read it. */
type PublishRequest = {
  configId: string;
  draftVersion: string;
  idempotencyKey: string;
  authority?: string;
  /** The route's own catalog read of this product for this request, read again when absent (#713, #656). */
  product?: CatalogProduct;
  /** This request's reads started alongside its fresh staff exchange (#656 O3). */
  readAhead?: PublishReadAhead;
  /** Take customization off the product instead of publishing the draft. Only a new command reads it: a recorded one
   * says itself what it publishes. */
  takeOff?: boolean;
};
/** #656 O3: reads started before this request's staff exchange stand only for the same installation and draft. */
function usableReadAhead(actor: Actor, productId: string, data: PublishRequest): PublishReadAhead | undefined {
  const ahead = data.readAhead;
  return ahead &&
    ahead.actor.shopId === actor.shopId &&
    ahead.actor.tenantShopId === actor.tenantShopId &&
    ahead.actor.installationGeneration === actor.installationGeneration &&
    ahead.productId === productId &&
    ahead.configId === data.configId &&
    ahead.draftVersion === data.draftVersion
    ? ahead
    : undefined;
}
/** What passed admission; its command checks again, under locks, that it still holds. */
type AdmittedPublish = {
  kind: 'admitted';
  capturedDraftDigest: string;
  shopCurrency: string;
  eligibility: Eligibility;
  previewAssets: { imageRevisionId: string; assetId: string }[];
};
/** A take-off depends on no plan: a merchant whose plan ended must still be able to sell the product plain. */
const TAKE_OFF_ALLOWED = async (): Promise<Eligibility> => ({ allowed: true, reason: null });
const NOT_PUBLISHED: Outcome = { kind: 'conflict', noEffect: true, message: 'This product has no live customization.' };
const SETUP_INCOMPLETE = 'At least one view, placement and method is required';
const UPLOAD_UNAVAILABLE = 'An uploaded product photo is no longer available. Choose another photo before publication.';
/** What a completed publish command that recorded no revision answers, now and on every replay. */
const REFUSED_PUBLISH: Record<string, Outcome | undefined> = {
  conflict: { kind: 'conflict', message: 'Draft changed. Reload before publication.' },
  open: { kind: 'conflict', message: 'A publication request is already in progress' },
  'not-published': NOT_PUBLISHED,
  'free-product': {
    kind: 'invalid',
    code: 'FREE_PRODUCT_TAKEN',
    noEffect: true,
    message: FREE_PRODUCT_TAKEN_REASON,
  },
  invalid: {
    kind: 'invalid',
    code: 'PUBLICATION_INCOMPLETE',
    message: SETUP_INCOMPLETE,
    validationIssues: [{ path: 'configuration', code: 'setup-incomplete', message: SETUP_INCOMPLETE }],
  },
  currency: {
    kind: 'invalid',
    code: 'SHOP_CURRENCY_CHANGED',
    message: 'Shop currency changed. Reload and review the draft.',
  },
};

/** Commands bind every product read and mutation to the verified current M3 tenant. */
export function createMerchantConfigService(input: {
  core: DurableCore;
  catalog: {
    get(actor: Actor, productId: string): Promise<CatalogProduct | null>;
    shopCurrency(actor: Actor): Promise<string>;
    /** One light read of product identity and shop currency for save and create (#713). */
    identity(actor: Actor, productId: string): Promise<CatalogProductIdentity>;
  };
  eligibility(actor: Actor, draft: MerchantDraft, productId: string): Promise<Eligibility>;
  /** The editor read's first half of `eligibility` (#713): the actor-only reads (the Partner subscription),
   * started alongside the read's other reads. The returned decision makes the same choice `eligibility`
   * would for that draft. `ahead` names the product of its first decision, whose Free reads may then start
   * alongside the subscription read; every later decision reads them itself. */
  readEligibility(
    actor: Actor,
    ahead?: { productId: string },
  ): Promise<(draft: MerchantDraft, productId: string) => Promise<Eligibility>>;
  /** Internal preparation on an eligible new publish command only. Reads, saves
   * and durable-request replay must never initialize technical resources.
   * `resend`: preparation needs the session token itself (first signing key) and the request's token
   * is too short for it; nothing was dispatched, and the request is resent with a new token. */
  /** After a staff draft write commits (create or save), or when staff open the review of a first publish: starts a
   * new store's Function setup early, so the wait before checkout Functions can block overlaps setup (spec §6.2).
   * For a draft write it runs in the background; its failure or delay never changes the write's outcome. Reads never
   * call it. */
  prepareDraft?(actor: Actor): Promise<void> | void;
  /** Until when a new store is preparing (spec §6.2), from checks already made; no I/O. Null when not known. */
  storePreparingUntil?(actor: Actor): string | null;
  preparePublication?(actor: Actor): Promise<{
    ready: boolean;
    reason: string | null;
    resend?: true;
    /** A new store's Functions do not block yet (spec §6.2): nothing was published, publish again after `readyAt`.
     * `STORE_SETUP_INTERRUPTED`: setting them up stopped part-way; publishing again resumes from the store. */
    code?: 'STORE_PREPARING' | 'STORE_SETUP_INTERRUPTED';
    readyAt?: string;
  }>;
  /** Capture outside command/tenant locks, then bind only to this exact draft.
   * Completed durable intents bypass capture, including provider recovery. `sources` are this draft's images
   * read ahead (#656 O3); capture uses them only for the same tenant, installation and draft. */
  capturePublicationPreviews?(
    actor: Actor,
    request: {
      productId: string;
      configId: string;
      draftVersion: string;
      idempotencyKey: string;
      draft: MerchantDraft;
      sources?: PublicationPreviewSources;
    },
  ): Promise<{ imageRevisionId: string; assetId: string }[]>;
  /** #656 O3: reads and inspects the images of capture's first group, with no effect (no row, claim or stored
   * object). `signal` aborts it and drops what it read. */
  prefetchPublicationPreviews?(
    actor: Actor,
    request: {
      productId: string;
      configId: string;
      draftVersion: string;
      idempotencyKey: string;
      draft: MerchantDraft;
      signal?: AbortSignal;
    },
  ): PublicationPreviewSources;
  publication(actor: Actor): Publication;
  activation?(actor: Actor): {
    advance(identity: ActivationIdentity, options?: ActivationAdvanceOptions): Promise<ActivationResult>;
  };
}) {
  const { core } = input;
  async function selectedPreviewCoverage(
    actor: Actor,
    productId: string,
    geometry: GeometryV1,
    bindings: readonly { imageRevisionId: string; assetId: string }[] | undefined,
  ) {
    if (geometry.views.some((view) => !view.image)) return false;
    const expected = new Map<string, { width: number; height: number }>();
    for (const view of geometry.views)
      for (const image of [...(view.image ? [view.image] : []), ...view.variantImages.map((item) => item.image)]) {
        const prior = expected.get(image.revisionId);
        if (prior && (prior.width !== image.width || prior.height !== image.height)) return false;
        expected.set(image.revisionId, { width: image.width, height: image.height });
      }
    if (!expected.size || !Array.isArray(bindings) || bindings.length !== expected.size) return false;
    const seen = new Set<string>();
    for (const binding of bindings) {
      const dimensions = expected.get(binding.imageRevisionId);
      if (
        !dimensions ||
        seen.has(binding.imageRevisionId) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(binding.assetId)
      )
        return false;
      seen.add(binding.imageRevisionId);
      const row = await core.merchantPreviews.get(
        { kind: 'merchant', shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration },
        binding.assetId,
      );
      if (
        !row ||
        row.assetId !== binding.assetId ||
        row.productId !== productId ||
        row.shopId !== actor.tenantShopId ||
        row.installationGeneration !== actor.installationGeneration ||
        row.imageRevisionId !== binding.imageRevisionId ||
        row.state !== 'USABLE' ||
        row.claimId !== null ||
        row.manifest?.width !== dimensions.width ||
        row.manifest.height !== dimensions.height ||
        row.originalKey !==
          `originals/merchant-previews/${actor.tenantShopId}/${actor.installationGeneration}/${binding.assetId}` ||
        row.previewKey !==
          `previews/merchant-previews/${actor.tenantShopId}/${actor.installationGeneration}/${binding.assetId}.png`
      )
        return false;
    }
    return true;
  }
  async function current(actor: Actor): Promise<void> {
    const scope = await core.tenants.getActiveAuthorizationScope({
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    });
    if (!scope || scope.shopDomain !== actor.shop || `gid://shopify/Shop/${scope.shopifyShopId}` !== actor.shopId)
      throw new Error('Current tenant installation required');
  }
  /** Whether every uploaded photo a view or a variant group shows is still there. */
  async function uploadsAvailable(actor: Actor, productId: string, geometry: GeometryV1): Promise<boolean> {
    const uploads = new Set(
      geometry.views
        .flatMap((view) => [...(view.image ? [view.image] : []), ...view.variantImages.map((item) => item.image)])
        .map((image) => image.revisionId)
        .filter((id) => id.startsWith('upload_')),
    );
    if (!uploads.size) return true;
    const kept = await core.merchantPreviews.getUploads(
      { shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration, kind: 'merchant' },
      productNumber(productId),
      [...uploads].map((id) => id.slice('upload_'.length)),
    );
    return kept.length === uploads.size;
  }
  async function currentLocked(actor: Actor, tx: DurableTransaction, authority?: string): Promise<void> {
    if (!actor.canRead || actor.expiresAtMs <= Date.now())
      throw new SelectedSetupAuthorityError('Current edit permission required');
    // The first lock of every command, before any of its effects; this transaction rolls back.
    if (!actor.canEdit) throw new SelectedEditPermissionError('Current edit permission required');
    const scope = await core.tenants.lockActiveAuthorizationScope(tx, {
      shopId: actor.tenantShopId,
      installationGeneration: actor.installationGeneration,
    });
    if (!scope || scope.shopDomain !== actor.shop || `gid://shopify/Shop/${scope.shopifyShopId}` !== actor.shopId)
      throw new Error('Current tenant installation required');
    if (authority !== undefined && authority !== sha256CanonicalJson(scope))
      throw new SelectedSetupAuthorityError('Selected setup authority changed');
  }
  function commandTransactions(actor: Actor, authority?: string) {
    return {
      run<T>(work: (tx: DurableTransaction) => Promise<T>): Promise<T> {
        return core.transactions.run(async (tx) => {
          // Reserve inserts reference shops and take a FK key-share lock. Lock
          // the current tenant first so concurrent commands cannot both upgrade
          // that shared lock to FOR UPDATE and deadlock inside their callbacks.
          await currentLocked(actor, tx, authority);
          return work(tx);
        });
      },
    };
  }
  /** `read` is the route's own catalog read of this product for this request (#713). */
  async function product(actor: Actor, gid: string, read?: CatalogProduct): Promise<CatalogProduct> {
    await configStage('database-read', () => current(actor));
    return ownProduct(read ?? (await configStage('product-read', () => input.catalog.get(actor, gid))), gid);
  }
  /** Save and create need the product's identity and the current shop currency only: one light read,
   * or the route's own read for this request (#713). Returns the shop currency. */
  async function productCurrency(actor: Actor, gid: string, source?: CatalogProductIdentity): Promise<string> {
    await configStage('database-read', () => current(actor));
    const read = source ?? (await configStage('product-read', () => input.catalog.identity(actor, gid)));
    if (!read.product || read.product.id !== gid) throw new Error('Product does not belong to current shop');
    return read.shopCurrency;
  }
  function command(actor: Actor, namespace: string, key: string, request: unknown) {
    return { shopId: actor.tenantShopId, namespace, key, requestDigest: sha256CanonicalJson(request) };
  }
  function publishCommand(
    actor: Actor,
    productId: string,
    { idempotencyKey, configId, draftVersion }: Pick<PublishRequest, 'idempotencyKey' | 'configId' | 'draftVersion'>,
  ) {
    return command(actor, 'm5-publish-config', idempotencyKey, { productId, configId, draftVersion });
  }
  /** #466: the projected state of this request when its hold was claimed or restored as abandoned. */
  async function abandonedOutcome(actor: Actor, configId: string, requestKey: string): Promise<Outcome | null> {
    const abandoned = await core.configs.getPublicationAbandonment(actor.tenantShopId, configId);
    if (!abandoned || abandoned.requestKey !== requestKey) return null;
    return {
      kind: 'accepted',
      revisionId: abandoned.revisionId,
      state: projectActivationPublicationState({
        phase: null,
        effectiveOperationId: null,
        operationId: abandoned.operationId,
        activationKind: abandoned.kind,
        operationStatus: abandoned.status,
        abandonedLatest: abandoned.kind === 'ABANDON_RESTORED',
      }),
    };
  }
  /** The editor read (#713). `found` settles the product read, started before this call; it throws for a
   * missing product. The config lookup and every read after it overlap that product read. */
  async function readConfig(actor: Actor, productId: string, found: () => Promise<CatalogProduct>) {
    let config: Awaited<ReturnType<DurableCore['configs']['getByProduct']>>;
    try {
      await configStage('database-read', () => current(actor));
      config = await configStage('database-read', () =>
        core.configs.getByProduct(actor.tenantShopId, productNumber(productId)),
      );
    } catch (error) {
      // A failed or missing product answers first, as when the product was read before these reads.
      await found();
      throw error;
    }
    const preparing = input.storePreparingUntil?.(actor);
    const storePreparing = preparing ? { storePreparingUntil: preparing } : {};
    if (!config) return { product: await found(), ...storePreparing, config: null };
    // The draft checks are synchronous; their outcome is applied below, after the currency read, as before.
    const checked = ((): { draft: MerchantDraft } | { error: unknown } => {
      try {
        const draft = validatedDraft(config.draftValue, actor, productId, false);
        validateLeanConfig(PublishedConfigSchema.parse(draftPublished(draft, actor, productId, 'draft')));
        return { draft };
      } catch (error) {
        return { error };
      }
    })();
    // #713: every read below depends only on the actor and this config, so all start together, while the
    // product read is still in flight; the decisions after them keep their order, so a failed read the
    // decision never reaches changes nothing, and a missing product discards them all.
    const shopCurrency = settle(configStage('shop-currency', () => input.catalog.shopCurrency(actor)));
    // The Partner read (one app-wide token and rate limit) starts exactly when the draft is valid and
    // required. Only a changed shop currency, unknown until the currency read it overlaps, can still
    // leave it unused; every other draft never reads the subscription, as before #713.
    const decideEligibility =
      'draft' in checked && checked.draft.mode === 'required'
        ? settle(configStage('partner-read', () => input.readEligibility(actor, { productId })))
        : null;
    const selectedRead = MerchantDraftSchema.safeParse(config.draftValue);
    const databaseReads = settle(
      configStage('database-read', () =>
        Promise.all([
          core.configs.getCurrentPublication(actor.tenantShopId, config.configId),
          core.configs.getAvailabilityRecovery(actor.tenantShopId, config.configId),
          core.configs.getPublicationAbandonment(actor.tenantShopId, config.configId),
          (async (): Promise<MerchantDraft['selectedSetup'] | null> => {
            if (!config.effectiveRevisionId || !selectedRead.success || !selectedRead.data.selectedSetup) return null;
            const source = await core.configs.getRevisionSourceScope(actor.tenantShopId, config.effectiveRevisionId);
            if (source?.installationGeneration !== actor.installationGeneration) return null;
            return (
              (await core.configs.getRevisionPresentation(actor.tenantShopId, config.effectiveRevisionId))
                ?.selectedSetup ?? null
            );
          })(),
          config.effectiveRevisionId
            ? core.configs.getRevisionGeometry(actor.tenantShopId, config.effectiveRevisionId)
            : null,
          config.effectiveRevisionId ? core.configs.inEffect(actor.tenantShopId, config.configId) : false,
        ]),
      ),
    );
    // The decision and view are about this product: a missing product answers before any of them.
    const item = await found();
    const [progress, recovery, abandonment, effectiveSetup, effectiveGeometry, inEffect] = await databaseReads();
    // A product whose customization was taken off has a technical live version, but nothing is published on it: the
    // editor shows it as the draft it can be published from again.
    const takenOff = effectiveGeometry?.mode === 'optional';
    const publishedSetup = takenOff ? null : effectiveSetup;
    const otherRecovery =
      recovery !== null &&
      (recovery.operationId !== progress?.operationId ||
        recovery.installationGeneration !== actor.installationGeneration);
    let eligibility: Pick<Eligibility, 'allowed' | 'reason' | 'freeProductTitle'> & { code?: PublishEligibilityCode };
    let currentShopCurrency: string | null = null;
    try {
      currentShopCurrency = await shopCurrency();
      if ('error' in checked) throw checked.error;
      const { draft } = checked;
      eligibility = item.isGiftCard
        ? { allowed: false, code: 'GIFT_CARD_UNSUPPORTED', reason: GIFT_CARD_UNSUPPORTED }
        : draft.mode !== 'required' || !decideEligibility
          ? {
              allowed: false,
              code: 'REQUIRED_MODE_REQUIRED',
              reason: 'Configured products require customization. Review and save the required policy.',
            }
          : draft.shopCurrency !== currentShopCurrency
            ? {
                allowed: false,
                code: 'SHOP_CURRENCY_CHANGED',
                reason: 'Shop currency changed. Review amounts and adopt the current shop currency.',
              }
            : await (await decideEligibility())(draft, productId);
    } catch (error) {
      eligibility =
        error instanceof Error && error.message.startsWith('Lean')
          ? {
              allowed: false,
              code: 'LEAN_PRICING_INVALID',
              reason: 'This historical configuration needs a new Lean price proposal before publication.',
            }
          : { allowed: false, code: 'PUBLICATION_UNAVAILABLE', reason: 'Draft or entitlement unavailable' };
    }
    const projectedState = projectActivationPublicationState({
      phase: progress?.phase ?? null,
      effectiveOperationId: config.effectiveOperationId,
      operationId: progress?.operationId ?? null,
      activationKind: progress?.activationKind ?? null,
      reconciliationKind: progress?.reconciliationKind,
      operationStatus: progress?.status,
      recoveryFromAnotherOperation: otherRecovery,
      abandonedLatest: abandonment?.kind === 'ABANDON_RESTORED' || unpreparedAbandoned(progress),
      holdPresent: progress?.holdPresent,
    });
    const publicationState = takenOff && projectedState === 'ACTIVE' ? 'DRAFT' : projectedState;
    // #466: after finalize the abandoned request leaves every current read; the view still names it,
    // so a journaled request for it settles as a terminal failure does.
    const abandonedView = publicationState === 'ABANDONED_RESTORED' ? abandonment : null;
    // The latest request took customization off and has not finished, or did not succeed.
    const takingOff = publicationState !== 'DRAFT' && (abandonedView ?? progress)?.mode === 'optional';
    // Undone, but a plan that ended, a changed shop currency or another failed request can still stop shoppers.
    const stillCustomizable =
      takingOff &&
      publicationState === 'ABANDONED_RESTORED' &&
      eligibility.allowed &&
      (await core.acceptedQuotes.getEffective(actor.tenantShopId, productNumber(productId)))?.config.shopCurrency ===
        currentShopCurrency;
    return {
      product: item,
      ...storePreparing,
      config: {
        configId: config.configId,
        installationGeneration: actor.installationGeneration,
        draftVersion: config.draftVersion,
        draft: config.draftValue,
        ...(publishedSetup ? { publishedSetup } : {}),
        currentShopCurrency,
        publication: {
          state: publicationState,
          revisionId: abandonedView?.revisionId ?? progress?.revisionId ?? config.effectiveRevisionId,
          sourceDraftVersion: abandonedView ? abandonedView.sourceDraftVersion : (progress?.sourceDraftVersion ?? null),
          requestKey: abandonedView ? abandonedView.requestKey : (progress?.requestKey ?? null),
          quiet: progress?.quiet ?? false,
          activeRevisionId: takenOff ? null : config.effectiveRevisionId,
          ...(inEffect ? { inEffect } : {}),
          ...(takingOff ? { takingOff } : {}),
          ...(stillCustomizable ? { stillCustomizable } : {}),
          reason: otherRecovery
            ? 'A prior installation or publication retains an availability hold. Operator recovery is required.'
            : publicationState === 'FAILED'
              ? 'This request is terminal. The prior effective revision remains unchanged.'
              : publicationState === 'REMOTE_READY_ACTIVATION_PENDING'
                ? 'Remote fields read back. Function identity and activation admission remain pending.'
                : publicationState === 'CONFLICT' ||
                    publicationState === 'OPERATOR_HOLD' ||
                    publicationState === 'RESTORATION_CONFLICT'
                  ? 'Publication requires operator review.'
                  : null,
          requiresAllChannelHold: progress ? progress.priorMode === null || progress.priorMode !== progress.mode : null,
          functionReadiness: progress
            ? config.effectiveOperationId === progress.operationId
              ? 'RELEASE_BOUND'
              : progress.activationKind === 'WAITING_RELEASE'
                ? 'RELEASE_BOUND_REQUIRED'
                : 'ACTIVATION_PENDING'
            : null,
        },
        // Only the answer leaves the server: the decision's Free internals (#945) stay here. A Free refusal names
        // its code and the holding product's title, so the editor can offer to choose this product instead.
        publishEligibility: otherRecovery
          ? {
              allowed: false,
              refusalCode: 'PUBLICATION_UNAVAILABLE' as const,
              reason: 'Availability recovery is required before another publication.',
            }
          : {
              allowed: eligibility.allowed,
              reason: eligibility.reason,
              // Every refusal names its code; a plan refusal without one is the generic plan refusal, as in a publish.
              ...(eligibility.allowed ? {} : { refusalCode: eligibility.code ?? 'PLAN_FEATURE_REQUIRED' }),
              ...(eligibility.code === 'FREE_PRODUCT_TAKEN'
                ? {
                    code: eligibility.code,
                    ...(eligibility.freeProductTitle ? { freeProductTitle: eligibility.freeProductTitle } : {}),
                  }
                : {}),
            },
      },
    };
  }
  /** Starts a new store's Function setup after a committed draft write, never delaying or changing it. */
  function draftWritten(actor: Actor) {
    const prepare = input.prepareDraft;
    if (!prepare) return;
    void Promise.resolve()
      .then(() => prepare(actor))
      .catch(() => undefined);
  }
  /** Whether the plan lets one publish request publish a draft. An allowed paid plan is reused for that same draft
   * within PUBLICATION_ELIGIBILITY_REUSE_MS of the read it was decided on; a refusal or Free is decided again. */
  function publishEligibility(actor: Actor, productId: string) {
    const allowed = new Map<string, number>();
    /** #656 O4: the Partner read behind this request's pre-command decision, kept only when that decision
     * allowed a paid plan. Set only for a new command (a replay or resend makes no pre-command decision), so
     * only that command's post-command decisions use it, within the reuse window from when the read started. */
    let commandSubscription: SubscriptionRead | null = null;
    /** `precommand`: only the pre-command decision passes it, with `early`, the subscription read started with
     * the request's staff exchange (#656 O3); it reads again if that read failed. */
    async function eligible(
      draft: MerchantDraft,
      precommand?: { early?: PublishReadAhead['eligibility'] },
    ): ReturnType<typeof input.eligibility> {
      const key = sha256CanonicalJson(draft);
      let checkedAt = Date.now();
      const reused = allowed.get(key);
      if (reused !== undefined && checkedAt - reused < PUBLICATION_ELIGIBILITY_REUSE_MS)
        return { allowed: true, reason: null };
      let subscription: SubscriptionRead | null = null;
      const result = await publicationStage('eligibility', async () => {
        if (precommand) {
          const early = precommand.early ? await precommand.early : null;
          if (early) subscription = early;
          else {
            const startedAt = Date.now();
            subscription = { decide: await input.readEligibility(actor), startedAt };
          }
        } else if (commandSubscription && checkedAt - commandSubscription.startedAt < PUBLICATION_ELIGIBILITY_REUSE_MS)
          // #656 O4: a new command's post-command decision is made for the immutable revision, on the Partner read
          // its pre-command decision used; the plan is as old as that read. Past the window, it reads again.
          subscription = commandSubscription;
        if (!subscription) return input.eligibility(actor, draft, productId);
        // A decision is as old as the read it used: it is reused from when that read started.
        checkedAt = subscription.startedAt;
        return subscription.decide(draft, productId);
      }).catch(
        (): Awaited<ReturnType<typeof input.eligibility>> => ({ allowed: false, reason: 'Entitlement unavailable' }),
      );
      // Free also depends on the merchant's current local product choice.
      const lasting = result.allowed && !result.singleProduct;
      if (lasting) allowed.set(key, checkedAt);
      else allowed.delete(key);
      if (precommand) commandSubscription = lasting ? (subscription as SubscriptionRead | null) : null;
      return result;
    }
    return eligible;
  }
  /** Prepares the store for a new command (signing key, release evidence); null once it is ready. */
  async function prepareStore(actor: Actor): Promise<Outcome | null> {
    const prepare = input.preparePublication;
    if (!prepare) return null;
    const preparation = await publicationStage('preparation', () => prepare(actor));
    if (preparation.ready) return null;
    if (preparation.resend) return resendOutcome();
    // Release collection is bounded by the session: one cut short by it is resent, not denied.
    return (
      resendWhenSessionEnds(actor) ?? {
        kind: 'invalid',
        code: preparation.code ?? 'PUBLICATION_UNAVAILABLE',
        ...(preparation.code === 'STORE_PREPARING' && preparation.readyAt ? { readyAt: preparation.readyAt } : {}),
        noEffect: true,
        message: preparation.reason ?? 'Publication preparation unavailable',
      }
    );
  }
  /** Whether an earlier publication of this product still has work or a hold. */
  async function publicationOpen(actor: Actor, configId: string, tx?: DurableTransaction): Promise<boolean> {
    const progress = await (tx
      ? core.configs.getCurrentPublicationInTransaction(tx, actor.tenantShopId, configId)
      : core.configs.getCurrentPublication(actor.tenantShopId, configId));
    if (!publicationSettled(progress)) return true;
    return !!(await (tx
      ? core.configs.getAvailabilityRecoveryInTransaction(tx, actor.tenantShopId, configId)
      : core.configs.getAvailabilityRecovery(actor.tenantShopId, configId)));
  }
  /** Everything a new publish must pass before its command: its draft is current and complete, its methods and plan
   * allow it, its customer previews are stored and the store is prepared. Records nothing about the publication. */
  async function admitPublish(
    actor: Actor,
    productId: string,
    data: PublishRequest,
    {
      catalogProduct,
      eligible,
      ahead,
    }: {
      catalogProduct: CatalogProduct;
      eligible: ReturnType<typeof publishEligibility>;
      ahead: PublishReadAhead | undefined;
    },
  ): Promise<Outcome | AdmittedPublish> {
    if (catalogProduct.isGiftCard)
      return { kind: 'invalid', code: 'GIFT_CARD_UNSUPPORTED', noEffect: true, message: GIFT_CARD_UNSUPPORTED };
    if (await publicationOpen(actor, data.configId)) return REFUSED_PUBLISH.open!;
    const before = await core.configs.getConfig(actor.tenantShopId, data.configId);
    if (!before || before.externalProductId !== productNumber(productId) || before.draftVersion !== data.draftVersion)
      return { kind: 'conflict', message: 'Draft changed. Reload before publication.' };
    let snapshot: ReturnType<typeof validatedDraft>;
    try {
      snapshot = validatedDraft(before.draftValue, actor, productId);
    } catch (error) {
      return invalidDraft(error);
    }
    if (snapshot.mode !== 'required')
      return {
        kind: 'invalid',
        code: 'REQUIRED_MODE_REQUIRED',
        noEffect: true,
        message: 'All configured products require customization. Save the required policy before publishing.',
      };
    if (snapshot.selectedSetup && !data.authority)
      throw new SelectedSetupAuthorityError('Selected setup authority required');
    const capturedDraftDigest = sha256CanonicalJson(snapshot);
    const draftUnchanged = async (tx: DurableTransaction) => {
      await currentLocked(actor, tx, data.authority);
      const checked = await core.configs.getConfigForUpdate(tx, actor.tenantShopId, data.configId);
      return (
        !!checked &&
        checked.externalProductId === productNumber(productId) &&
        checked.draftVersion === data.draftVersion &&
        sha256CanonicalJson(validatedDraft(checked.draftValue, actor, productId)) === capturedDraftDigest
      );
    };
    const selectedSetup = snapshot.selectedSetup;
    if (selectedSetup) {
      const methodAdmission = await core.transactions.run(async (tx) => {
        if (!(await draftUnchanged(tx))) return 'conflict';
        const current = await selectedMethodPublicationIsCurrent(core, tx, actor, selectedSetup, snapshot.shopCurrency);
        return current ? 'current' : 'review';
      });
      if (methodAdmission === 'conflict')
        return { kind: 'conflict', noEffect: true, message: 'Draft changed. Reload before publication.' };
      if (methodAdmission === 'review')
        return {
          kind: 'invalid',
          code: 'METHOD_REVIEW_REQUIRED',
          noEffect: true,
          message:
            'Method defaults changed or a method was deleted. Save and review the current draft before publishing.',
        };
    }
    const selectedProblems = selectedPublicationProblems(snapshot, catalogProduct);
    if (selectedProblems.length)
      return {
        kind: 'invalid',
        code: 'PUBLICATION_INCOMPLETE',
        message: selectedProblems[0]!.message,
        validationIssues: selectedProblems.map((problem) => ({ path: 'selectedSetup', ...problem })),
      };
    if (!(await uploadsAvailable(actor, productId, snapshot.geometry)))
      return {
        kind: 'invalid',
        code: 'PUBLICATION_INCOMPLETE',
        noEffect: true,
        message: UPLOAD_UNAVAILABLE,
        validationIssues: [{ path: 'selectedSetup', code: 'upload-unavailable', message: UPLOAD_UNAVAILABLE }],
      };
    if (snapshot.geometry.views.length === 0 || snapshot.placements.length === 0 || snapshot.methods.length === 0)
      return {
        kind: 'invalid',
        code: 'PUBLICATION_INCOMPLETE',
        message: SETUP_INCOMPLETE,
        validationIssues: [{ path: 'configuration', code: 'setup-incomplete', message: SETUP_INCOMPLETE }],
      };
    // Two independent provider reads, run together; a changed currency is still reported first.
    // The subscription read is drained before a currency failure is rethrown.
    const checkingEligibility = eligible(snapshot, { early: ahead?.eligibility });
    // Handled now so a rejection while the currency read is pending is never unhandled; awaited below.
    checkingEligibility.catch(() => undefined);
    const shopCurrency = await publicationStage('shop-currency', () => input.catalog.shopCurrency(actor)).catch(
      async (error) => {
        await checkingEligibility.catch(() => undefined);
        throw error;
      },
    );
    const eligibility = await checkingEligibility;
    if (snapshot.shopCurrency !== shopCurrency)
      return {
        kind: 'invalid',
        code: 'SHOP_CURRENCY_CHANGED',
        message: 'Shop currency changed. Reload and review the draft.',
      };
    if (!eligibility.allowed)
      return {
        kind: 'invalid',
        code: eligibility.code ?? 'PLAN_FEATURE_REQUIRED',
        noEffect: true,
        message: eligibility.reason ?? 'Publication feature unavailable',
      };
    const capture = input.capturePublicationPreviews;
    if (!capture) throw new Error('Complete customer previews are unavailable');
    const beforeCapture = resendWhenSessionEnds(actor);
    if (beforeCapture) return beforeCapture;
    const previewAssets = await publicationStage('preview-capture', async () => {
      // #656 O3: started before the gates, but only read; capture's writes start here, after them.
      const sources = ahead ? await ahead.previews : null;
      return capture(actor, {
        productId,
        configId: data.configId,
        draftVersion: data.draftVersion,
        idempotencyKey: data.idempotencyKey,
        draft: structuredClone(snapshot),
        ...(sources ? { sources } : {}),
      });
    });
    const verified = await publicationStage('preview-verify', async () =>
      (await core.transactions.run(draftUnchanged))
        ? selectedPreviewCoverage(actor, productNumber(productId), snapshot.geometry, previewAssets)
        : ('conflict' as const),
    );
    if (verified === 'conflict') return { kind: 'conflict', message: 'Draft changed. Reload before publication.' };
    if (!verified) throw new Error('Complete customer previews are unavailable');
    const beforePreparation = resendWhenSessionEnds(actor);
    if (beforePreparation) return beforePreparation;
    const unprepared = await prepareStore(actor);
    if (unprepared) return unprepared;
    return { kind: 'admitted', capturedDraftDigest, shopCurrency, eligibility, previewAssets };
  }
  /** One immutable revision with its publication intent, for the command that records it; its result reference. */
  async function recordRevision(
    tx: DurableTransaction,
    actor: Actor,
    data: PublishRequest,
    revision: Pick<
      Parameters<DurableCore['configs']['createValidatedRevision']>[1],
      'revisionId' | 'geometry' | 'presentation' | 'previewAssets' | 'mode'
    > & { publishedValue: { productId: string; revisionId: string } },
  ): Promise<string> {
    const { revisionId, mode } = revision;
    // The worker may still be removing fields an earlier installation left on this product (publication-flow.md).
    const fencedUntil = await core.leftoverProductFields.fencedUntil(
      tx,
      actor.tenantShopId,
      String(revision.publishedValue.productId),
    );
    if (fencedUntil) throw new ProductFieldsFencedError(fencedUntil);
    await core.configs.createValidatedRevision(tx, {
      ...revision,
      shopId: actor.tenantShopId,
      configId: data.configId,
      sourceDraftVersion: data.draftVersion,
      sourceInstallationGeneration: actor.installationGeneration,
      createdByRef: actor.staffId,
    });
    await core.configs.setCurrentPublicationPointer(tx, {
      shopId: actor.tenantShopId,
      configId: data.configId,
      revisionId,
      installationGeneration: actor.installationGeneration,
      sourceDraftVersion: data.draftVersion,
      idempotencyKey: data.idempotencyKey,
    });
    const occurredAt = new Date();
    await core.outbox.add(
      tx,
      newOutboxEvent({
        shopId: actor.tenantShopId,
        installationGeneration: actor.installationGeneration,
        eventType: 'm5.publication.intent',
        schemaVersion: 1,
        aggregateRef: data.configId,
        businessKey: revisionId,
        payload: {
          configId: data.configId,
          revisionId,
          installationGeneration: actor.installationGeneration,
          sourceDraftVersion: data.draftVersion,
          idempotencyKey: data.idempotencyKey,
        },
        occurredAt,
        availableAt: occurredAt,
        retentionClass: 'publication-intent',
        purgeAfter: new Date(occurredAt.getTime() + 180 * 86400000),
      }),
    );
    return `${revisionId}:${mode}`;
  }
  /** Admits and records a take-off: the live version again, no longer required. Everything after it is a publish. */
  async function recordTakeOff(actor: Actor, productId: string, data: PublishRequest): Promise<Outcome | string> {
    if (await publicationOpen(actor, data.configId)) return REFUSED_PUBLISH.open!;
    const before = await core.configs.getConfig(actor.tenantShopId, data.configId);
    if (!before || before.externalProductId !== productNumber(productId)) return NOT_PUBLISHED;
    const live = await readLiveVersion(core, actor.tenantShopId, before.effectiveRevisionId);
    if (!live) return NOT_PUBLISHED;
    const unprepared = await prepareStore(actor);
    if (unprepared) return unprepared;
    const beforeCommand = resendWhenSessionEnds(actor);
    if (beforeCommand) return beforeCommand;
    const { resultRef } = await publicationStage('command', () =>
      executeCommand(
        commandTransactions(actor, data.authority),
        core.commands,
        publishCommand(actor, productId, data),
        async (tx) => {
          const config = await core.configs.getConfigForUpdate(tx, actor.tenantShopId, data.configId);
          if (await publicationOpen(actor, data.configId, tx)) return 'open';
          if (config?.effectiveRevisionId !== live.revisionId) return 'not-published';
          const revisionId = randomUUID();
          return recordRevision(tx, actor, data, {
            revisionId,
            publishedValue: { ...live.content, revisionId },
            geometry: live.geometry,
            presentation: live.presentation,
            mode: 'optional',
          });
        },
      ),
    );
    return resultRef;
  }
  /** Commits the admitted draft as an immutable revision with its publication intent, under the tenant and config
   * locks, or refuses it (REFUSED_PUBLISH) when what was admitted no longer holds. */
  async function recordPublish(
    actor: Actor,
    productId: string,
    data: PublishRequest,
    { capturedDraftDigest, shopCurrency, eligibility, previewAssets }: AdmittedPublish,
  ): Promise<string> {
    const { resultRef } = await publicationStage('command', () =>
      executeCommand(
        commandTransactions(actor, data.authority),
        core.commands,
        publishCommand(actor, productId, data),
        async (tx) => {
          const config = await core.configs.getConfigForUpdate(tx, actor.tenantShopId, data.configId);
          if (
            !config ||
            config.externalProductId !== productNumber(productId) ||
            config.draftVersion !== data.draftVersion
          )
            return 'conflict';
          // The config row serializes different command keys for the same draft.
          if (await publicationOpen(actor, data.configId, tx)) return 'open';
          const draft = validatedDraft(config.draftValue, actor, productId);
          if (sha256CanonicalJson(draft) !== capturedDraftDigest) return 'conflict';
          if (draft.shopCurrency !== shopCurrency) return 'currency';
          const geometry = draft.geometry as GeometryV1;
          if (geometry.views.length === 0 || draft.placements.length === 0 || draft.methods.length === 0)
            return 'invalid';
          if (eligibility.singleProduct) {
            const selected = await core.preferences.readFreeProduct(
              actor.tenantShopId,
              actor.installationGeneration,
              tx,
            );
            const numericProductId = productNumber(productId);
            // #945: a choice the decision found deleted in Shopify is replaced; any other choice still holds.
            const replaceable = selected === null || selected === eligibility.staleFreeProduct;
            if (selected !== numericProductId && !replaceable) return 'free-product';
            // The replaced choice is gone from Shopify: its stored setup is marked, never removed, so live
            // reads (the Home checklist, method changes) skip it from now on.
            if (selected !== null && selected !== numericProductId)
              await core.configs.markShopifyDeleted(tx, actor.tenantShopId, selected);
            if (selected !== numericProductId)
              await core.preferences.chooseFreeProduct(
                tx,
                actor.tenantShopId,
                actor.installationGeneration,
                numericProductId,
              );
          }
          const revisionId = randomUUID();
          const published = draftPublished(draft, actor, productId, revisionId);
          const { revisionContentHash: _discard, ...content } = published;
          return recordRevision(tx, actor, data, {
            revisionId,
            publishedValue: content,
            geometry: { version: GEOMETRY_VERSION, value: geometry },
            presentation: {
              version: 'm5-presentation-v1',
              labels: draft.labels ?? {},
              ...(draft.selectedSetup ? { selectedSetup: draft.selectedSetup } : {}),
            },
            previewAssets,
            mode: draft.mode,
          });
        },
      ),
    );
    return resultRef;
  }
  /** The draft a recorded revision was made of, complete with its stored previews; null when the shop currency has
   * changed since. `shopCurrency` is this request's own read, made again when absent. */
  async function recordedDraft(
    actor: Actor,
    configId: string,
    revisionId: string,
    shopCurrency: string | null,
  ): Promise<MerchantDraft | null> {
    // A command can commit its immutable revision before prepare or advance reaches Shopify.
    // Recovery must authorize that exact revision again; the editable draft may have changed.
    const revision = await core.configs.getValidatedPublishedRevision(actor.tenantShopId, revisionId);
    const geometry = await core.configs.getRevisionGeometry(actor.tenantShopId, revisionId);
    if (!revision || revision.configId !== configId || !geometry || geometry.mode !== 'required')
      throw new Error('Immutable publication revision unavailable');
    const published = PublishedConfigSchema.parse(revision.publishedValue);
    if (
      published.shopCurrency !==
      (shopCurrency ?? (await publicationStage('shop-currency', () => input.catalog.shopCurrency(actor))))
    )
      return null;
    const presentation = await core.configs.getRevisionPresentation(actor.tenantShopId, revisionId);
    if (presentation?.selectedSetup) {
      const frozen = await core.merchantPreviews.getForRevision(
        { shopId: actor.tenantShopId, installationGeneration: actor.installationGeneration },
        { productId: published.productId, revisionId },
      );
      if (
        !(await selectedPreviewCoverage(
          actor,
          published.productId,
          geometry.value as GeometryV1,
          frozen.map((row) => ({ imageRevisionId: row.imageRevisionId, assetId: row.assetId })),
        ))
      )
        throw new Error('Immutable customer previews are unavailable');
    }
    return MerchantDraftSchema.parse({
      version: 'm5-merchant-draft-v1',
      mode: 'required',
      shopCurrency: published.shopCurrency,
      methods: published.methods,
      placements: published.placements,
      productionOptions: published.productionOptions,
      pricingRules: published.pricingRules,
      geometry: geometry.value,
    });
  }
  /** Advances a prepared publication and its activation, one persisted step at a time, until it is active, waits for
   * something this request cannot do, stops making progress or the session cannot cover the next step. */
  async function advancePublish(
    actor: Actor,
    {
      configId,
      revisionId,
      eligible,
      publication,
      prepared,
    }: {
      configId: string;
      revisionId: string;
      /** Whether the plan still allows this version, asked before every step. */
      eligible: () => Promise<Eligibility>;
      publication: Publication;
      prepared: Awaited<ReturnType<Publication['prepare']>>;
    },
  ): Promise<Outcome> {
    const { operationId } = prepared;
    let phase: string = prepared.phase;
    const activation = input.activation?.(actor);
    let reconciliationFailure: 'CONFLICT' | 'OPERATOR_HOLD' | null = null;
    let progressToken = phase;
    let unchanged = 0;
    let activationKind: ActivationResult['kind'] | null = null;
    // #656 O4: set right after the step whose activation decision committed (its publication step reported the
    // remote fields ready). The next step restores availability without first running the publication's active
    // check of the three fields: the restore reads and exactly checks the same fields itself, later, before its
    // claim can lead to a write (spec §6.2: every check at dispatch). Later steps run that check as before.
    let restoreNext = false;
    for (let attempt = 0; attempt < 16; attempt++) {
      if (activation) {
        await current(actor);
        const eligibility = await eligible();
        if (!eligibility.allowed)
          return {
            kind: 'invalid',
            code: eligibility.code ?? 'PLAN_FEATURE_REQUIRED',
            message: eligibility.reason ?? 'Publication feature unavailable',
          };
      }
      const restoring = restoreNext;
      restoreNext = false;
      let advanced: Awaited<ReturnType<Publication['advance']>> | null = null;
      if (!restoring) {
        // The stop points: between persisted steps, before each advance that can write to a provider.
        const beforePublicationStep = resendWhenSessionEnds(actor, revisionId);
        if (beforePublicationStep) return beforePublicationStep;
        advanced = await publicationStage('publication-advance', () =>
          publication.advance(actor.tenantShopId, configId, operationId),
        );
        phase = advanced.phase;
        if (advanced.kind === 'ABANDONED') break; // #466: claimed or restored; nothing was read or written
        if (advanced.kind === 'CONFLICT' || advanced.kind === 'OPERATOR_HOLD') {
          reconciliationFailure = advanced.kind;
          break;
        }
      }
      // While activation is HELD (or a same-mode PUBLICATION_PENDING), a PENDING step leaves it
      // where it was: activation only waits for the remaining field writes. PENDING means a field
      // was written and read back, or a write was retryable (network/ambiguous) or not dispatched.
      // Either way the next step re-checks its admission (the owned hold) before any write, so
      // re-running activation here would only repeat that observation (#436). Every other outcome,
      // including ADMISSION_PENDING, runs activation.
      const activationWaiting: boolean =
        advanced?.kind === 'PENDING' && (activationKind === 'HELD' || activationKind === 'PUBLICATION_PENDING');
      const beforeActivationStep = activation && !activationWaiting ? resendWhenSessionEnds(actor, revisionId) : null;
      if (beforeActivationStep) return beforeActivationStep;
      const activated: Pick<ActivationResult, 'kind'> | null = activation
        ? activationWaiting
          ? { kind: activationKind! }
          : await publicationStage('activation-advance', () =>
              activation.advance(
                { shopId: actor.tenantShopId, configId, operationId },
                // #656 O4: a step that commits the hold intent goes on to acquire the hold.
                { acquireAfterHoldIntent: true },
              ),
            )
        : null;
      activationKind = activated?.kind ?? null;
      if (activated?.kind === 'ABANDONED') break;
      restoreNext =
        advanced?.kind === 'REMOTE_READY_ACTIVATION_PENDING' && activated?.kind === 'ACTIVATED_RESTORATION_PENDING';
      // A restore step skips `publication.advance`, so it repeats the previous step's phase once: `unchanged`
      // can reach 1 there, but not 2, since the next step advances the publication again.
      const token = `${phase}:${activated?.kind ?? advanced?.kind}`;
      unchanged = token === progressToken ? unchanged + 1 : 0;
      progressToken = token;
      if (activated && ['WAITING_RELEASE', 'OPERATOR_HOLD', 'ACTIVE'].includes(activated.kind)) break;
      if ((!activation && advanced?.kind !== 'PENDING') || unchanged >= 2) break;
    }
    const observed = await core.configs.getCurrentPublication(actor.tenantShopId, configId);
    const recorded = await core.configs.getConfig(actor.tenantShopId, configId);
    const abandonment = await core.configs.getPublicationAbandonment(actor.tenantShopId, configId);
    return {
      kind: 'accepted',
      revisionId,
      state:
        reconciliationFailure ??
        projectActivationPublicationState({
          abandonedLatest: abandonment?.revisionId === revisionId && abandonment.kind === 'ABANDON_RESTORED',
          phase: activation && observed?.operationId === revisionId ? observed.phase : phase,
          effectiveOperationId: recorded?.effectiveOperationId ?? null,
          operationId: revisionId,
          activationKind: observed?.operationId === revisionId ? observed.activationKind : null,
          reconciliationKind: observed?.operationId === revisionId ? observed.reconciliationKind : null,
          operationStatus: observed?.operationId === revisionId ? observed.status : undefined,
        }),
    };
  }
  const service = {
    async reconcile(
      actor: Actor,
      productId: string,
      data: { stage: 'create' | 'save' | 'publish'; operationKey: string; authority: string },
    ): Promise<{ kind: 'resolved'; publicationRecorded?: boolean }> {
      await product(actor, productId);
      const identity = command(
        actor,
        data.stage === 'create' ? 'm5-create-config' : data.stage === 'save' ? 'm5-save-draft' : 'm5-publish-config',
        `${data.operationKey}:${data.stage}`,
        { version: 'selected-command-reconciliation-v1', productId, authority: data.authority },
      );
      let inspectReceipt = false;
      let publicationRecorded = false;
      await commandTransactions(actor, data.authority).run(async (tx) => {
        // Same tenant-first lock order and original unique operation key as the write.
        // An absent write is fenced before any late request can reserve it; an
        // in-flight transaction settles before reserve can observe its receipt.
        const prior = await core.commands.reserve(tx, identity);
        if (prior.kind === 'reserved') await core.commands.complete(tx, identity, 'reconciled:no-effect');
        else if (prior.kind === 'digest_conflict') inspectReceipt = true;
      });
      if (inspectReceipt) {
        const receipt = await core.commands.lookup(identity);
        if (receipt?.status !== 'completed' || !receipt.resultRef)
          throw new Error('Original command still requires reconciliation');
        publicationRecorded =
          data.stage === 'publish' &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:(?:required|optional)$/.test(receipt.resultRef);
      }
      return { kind: 'resolved', ...(data.stage === 'publish' ? { publicationRecorded } : {}) };
    },
    /** `read` is the route's own catalog read of this product for this request (#713): a finished read, or
     * one still in flight, which the reads below overlap. A missing product throws ConfigProductNotFoundError
     * once that read settles, and every read started meanwhile is discarded. */
    async read(actor: Actor, productId: string, read?: CatalogProduct | Promise<CatalogProduct | null>) {
      // Observed now, so a failure is never unhandled when this read stops first.
      const found = settle(
        read === undefined
          ? configStage('product-read', () => input.catalog.get(actor, productId))
          : Promise.resolve(read),
      );
      return readConfig(actor, productId, async () => ownProduct(await found(), productId));
    },
    async create(
      actor: Actor,
      productId: string,
      key: string,
      authority?: string,
      source?: CatalogProductIdentity,
    ): Promise<Outcome> {
      const currency = await productCurrency(actor, productId, source);
      let result: { kind: 'executed' | 'replayed'; resultRef: string };
      try {
        result = await configStage('transaction', () =>
          executeCommand(
            commandTransactions(actor, authority),
            core.commands,
            command(actor, 'm5-create-config', key, { productId, ...(authority ? { authority } : {}) }),
            async (tx) => {
              if (await core.configs.getByProductForUpdate(tx, actor.tenantShopId, productNumber(productId)))
                return 'occupied';
              const created = await core.configs.createConfig(tx, {
                shopId: actor.tenantShopId,
                configId: randomUUID(),
                externalProductId: productNumber(productId),
                draftSchemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
                draftValue: initialDraft(currency),
              });
              return createdReceipt(created.configId, created.draftVersion, currency);
            },
          ),
        );
      } catch (error) {
        if (targetOccupied(error)) return { kind: 'conflict', message: 'Product already has a configuration' };
        throw error;
      }
      if (result.resultRef === 'occupied') return { kind: 'conflict', message: 'Product already has a configuration' };
      draftWritten(actor);
      return createdOutcome(result.resultRef, actor);
    },
    async preparingUntil(actor: Actor, productId: string): Promise<string | null> {
      await input.prepareDraft?.(actor);
      const fenced = await commandTransactions(actor).run((tx) =>
        core.leftoverProductFields.fencedUntil(tx, actor.tenantShopId, productNumber(productId)),
      );
      const known = [input.storePreparingUntil?.(actor), fenced?.toISOString()].filter((at) => !!at) as string[];
      return known.sort().at(-1) ?? null;
    },
    async save(
      actor: Actor,
      productId: string,
      data: {
        configId: string;
        draftVersion: string;
        draft: unknown;
        idempotencyKey: string;
        authority?: string;
      },
      source?: CatalogProductIdentity,
    ): Promise<Outcome> {
      // #713: the shop currency comes from the same light read as the product identity; it is compared
      // with the draft inside the version-checked transaction below, as before.
      const shopCurrency = await productCurrency(actor, productId, source);
      let draft: MerchantDraft;
      try {
        draft = validatedDraft(data.draft, actor, productId);
      } catch (error) {
        return invalidDraft(error);
      }
      if (draft.mode !== 'required')
        return {
          kind: 'invalid',
          code: 'REQUIRED_MODE_REQUIRED',
          noEffect: true,
          message:
            'All configured products require customization. Review and save the required policy before publishing.',
        };
      if (draft.selectedSetup && !data.authority)
        throw new SelectedSetupAuthorityError('Selected setup authority required');
      let result: { kind: 'executed' | 'replayed'; resultRef: string };
      try {
        result = await configStage('transaction', () =>
          executeCommand(
            commandTransactions(actor, data.authority),
            core.commands,
            command(actor, 'm5-save-draft', data.idempotencyKey, {
              productId,
              configId: data.configId,
              draftVersion: data.draftVersion,
              draft,
              ...(data.authority ? { authority: data.authority } : {}),
            }),
            async (tx) => {
              if (draft.shopCurrency !== shopCurrency) return 'currency';
              const config = await core.configs.getConfigForUpdate(tx, actor.tenantShopId, data.configId);
              if (!config || config.externalProductId !== productNumber(productId)) return 'conflict';
              if (config.draftVersion !== data.draftVersion) return 'conflict';
              const previousSetup = MerchantDraftSchema.parse(config.draftValue).selectedSetup;
              if (previousSetup && !draft.selectedSetup) return 'method-links';
              let resolvedDraft: MerchantDraft;
              try {
                resolvedDraft = draft.selectedSetup
                  ? validatedDraft(
                      {
                        ...draft,
                        selectedSetup: await reconcileIncomingSelectedSetup(
                          core,
                          tx,
                          actor,
                          draft.selectedSetup,
                          draft.shopCurrency,
                          previousSetup,
                        ),
                      },
                      actor,
                      productId,
                    )
                  : draft;
              } catch (error) {
                if (error instanceof SelectedMethodBindingContinuityError) return 'method-links';
                throw error;
              }
              const updated = await core.configs.updateDraft(tx, {
                shopId: actor.tenantShopId,
                configId: data.configId,
                expectedVersion: data.draftVersion,
                schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
                draftValue: resolvedDraft,
              });
              return updated.kind === 'updated' ? `saved:${updated.config.draftVersion}` : 'conflict';
            },
          ),
        );
      } catch (error) {
        // Re-validation after Method reconciliation rolls back the whole command, including its key,
        // and reports the same coded rejection as the pre-transaction check.
        if (error instanceof DraftValidationError) return invalidDraft(error);
        throw error;
      }
      if (result.resultRef.startsWith('saved:')) draftWritten(actor);
      return result.resultRef === 'conflict'
        ? { kind: 'conflict', noEffect: true, message: 'Draft changed. Reload and review the current version.' }
        : result.resultRef === 'currency'
          ? {
              kind: 'invalid',
              code: 'SHOP_CURRENCY_CHANGED',
              noEffect: true,
              message: 'Shop currency changed. Reload and review the draft.',
            }
          : result.resultRef === 'method-links'
            ? {
                kind: 'invalid',
                code: 'METHOD_LINKS_CHANGED',
                noEffect: true,
                message: 'Configured Method inheritance metadata changed. Reload and review the draft.',
              }
            : { kind: 'saved', draftVersion: result.resultRef.slice('saved:'.length) };
    },
    /** Removes a product's setup: its draft becomes the blank one a new setup starts with, which the Products list and
     * the editor read as no setup. The row and its published revisions stay, so orders keep their design, production
     * sheet and downloads. Refused while its publication is in effect or one still has work, and when the saved draft
     * is another version than the merchant saw. */
    async remove(
      actor: Actor,
      productId: string,
      { draftVersion, idempotencyKey }: { draftVersion: string; idempotencyKey: string },
      source?: CatalogProductIdentity,
    ): Promise<'removed' | 'live' | 'changed'> {
      const currency = await productCurrency(actor, productId, source);
      const { resultRef } = await configStage('transaction', () =>
        executeCommand(
          commandTransactions(actor),
          core.commands,
          command(actor, 'm5-remove-setup', idempotencyKey, { productId, draftVersion }),
          async (tx) => {
            const config = await core.configs.getByProductForUpdate(tx, actor.tenantShopId, productNumber(productId));
            if (!config) return 'removed';
            if (
              (await publicationOpen(actor, config.configId, tx)) ||
              (await core.configs.inEffect(actor.tenantShopId, config.configId, tx))
            )
              return 'live';
            if (config.draftVersion !== draftVersion) return 'changed';
            const updated = await core.configs.updateDraft(tx, {
              shopId: actor.tenantShopId,
              configId: config.configId,
              expectedVersion: config.draftVersion,
              schemaVersion: CONFIG_DRAFT_STORAGE_VERSION,
              draftValue: initialDraft(currency),
            });
            if (updated.kind !== 'updated') throw new Error('Locked draft changed');
            return 'removed';
          },
        ),
      );
      return resultRef === 'live' || resultRef === 'changed' ? resultRef : 'removed';
    },
    /** #656 O3: starts the publish reads that have no effect, for the route to run alongside the request's
     * fresh staff exchange: the Partner subscription read (the app's credential, not the staff grant that
     * exchange replaces) and, for a command not yet recorded on the current required draft, the preview sources
     * of capture's first group. Its own reads (the command, the config and the preview rows) are database reads
     * under the route's actor. Nothing here writes, claims or dispatches; `publish` decides with them only after
     * the exchange. */
    readAhead(
      actor: Actor,
      productId: string,
      data: { configId: string; draftVersion: string; idempotencyKey: string },
    ): PublishReadAhead {
      const identity = {
        actor: {
          shopId: actor.shopId,
          tenantShopId: actor.tenantShopId,
          installationGeneration: actor.installationGeneration,
        },
        productId,
        configId: data.configId,
        draftVersion: data.draftVersion,
      };
      // A staff member who may not edit starts no read: the exchange refuses the publish.
      if (!actor.canEdit)
        return {
          ...identity,
          eligibility: Promise.resolve(null),
          previews: Promise.resolve(null),
          abort: () => {},
          settled: Promise.resolve(),
        };
      const controller = new AbortController();
      // The command and the config, read first (milliseconds): a recorded command needs neither read below.
      const recorded = Promise.all([
        core.commands.lookup(publishCommand(actor, productId, data)),
        core.configs.getConfig(actor.tenantShopId, data.configId),
      ]);
      // A replay or resend decides after its command, with its own Partner read: reading here too would
      // spend a second read of the app's Partner quota.
      const eligibility = recorded
        .then(
          async ([prior]) => {
            if (prior || controller.signal.aborted) return null;
            const startedAt = Date.now();
            const decide = await publicationStage('partner-read', () => input.readEligibility(actor));
            return { decide, startedAt };
          },
          () => null,
        )
        .catch(() => null);
      const prefetch = input.prefetchPublicationPreviews;
      const previews = (async (): Promise<PublicationPreviewSources | null> => {
        if (!prefetch) return null;
        const [prior, config] = await recorded;
        // A known command key captures nothing new; publish refuses another draft before capture.
        if (
          controller.signal.aborted ||
          prior ||
          !config ||
          config.externalProductId !== productNumber(productId) ||
          config.draftVersion !== data.draftVersion
        )
          return null;
        const draft = validatedDraft(config.draftValue, actor, productId);
        if (draft.mode !== 'required') return null;
        return prefetch(actor, {
          productId,
          configId: data.configId,
          draftVersion: data.draftVersion,
          idempotencyKey: data.idempotencyKey,
          draft: structuredClone(draft),
          signal: controller.signal,
        });
      })().catch(() => null);
      return {
        ...identity,
        eligibility,
        previews,
        abort: () => controller.abort(),
        settled: Promise.all([eligibility, previews.then((sources) => sources?.settled)]).then(() => {}),
      };
    },
    async publish(actor: Actor, productId: string, data: PublishRequest): Promise<Outcome> {
      // #468: the publish runs under this request's staff session. It starts the next step only
      // while the session can cover it, so it stops between persisted steps, never inside one; the
      // client re-sends the same idempotent request with a new session token and the work resumes
      // from the persisted command, previews, release evidence and publication state.
      const ahead = usableReadAhead(actor, productId, data);
      // Anything else is dropped now.
      if (!ahead) data.readAhead?.abort();
      // #466: an abandoned request is answered before any resend, and never resent or resumed.
      const abandoned = await abandonedOutcome(actor, data.configId, data.idempotencyKey);
      if (abandoned) return abandoned;
      const stop = resendWhenSessionEnds(actor);
      if (stop) return stop;
      const catalogProduct = await publicationStage('product-read', () => product(actor, productId, data.product));
      if (data.authority) await core.transactions.run((tx) => currentLocked(actor, tx, data.authority));
      const eligible = publishEligibility(actor, productId);
      // Set when this request admits a new intent; a replay or recovery reads the currency again.
      let requestShopCurrency: string | null = null;
      const identity = publishCommand(actor, productId, data);
      const prior = await core.commands.lookup(identity);
      if (prior && prior.requestDigest !== identity.requestDigest)
        return { kind: 'conflict', message: 'Idempotency key was used for another request' };
      let resultRef = prior?.status === 'completed' ? prior.resultRef : null;
      if (!resultRef && data.takeOff) {
        const recorded = await recordTakeOff(actor, productId, data);
        if (typeof recorded !== 'string') return recorded;
        resultRef = recorded;
      }
      if (!resultRef) {
        const admitted = await admitPublish(actor, productId, data, { catalogProduct, eligible, ahead });
        if (admitted.kind !== 'admitted') return admitted;
        // Preparation and the durable command are one span: the command commits under the session.
        const beforeCommand = resendWhenSessionEnds(actor);
        if (beforeCommand) return beforeCommand;
        resultRef = await recordPublish(actor, productId, data, admitted);
        requestShopCurrency = admitted.shopCurrency;
      }
      // #656 O3: past capture, or never capturing (a recorded command), nothing read ahead is used again.
      data.readAhead?.abort();
      const refused = REFUSED_PUBLISH[resultRef];
      if (refused) return refused;
      const [revisionId, mode] = resultRef.split(':');
      if (!revisionId || (mode !== 'required' && mode !== 'optional'))
        throw new Error('Invalid durable publish result');
      const sourceScope = await core.configs.getRevisionSourceScope(actor.tenantShopId, revisionId);
      if (!sourceScope || sourceScope.installationGeneration !== actor.installationGeneration)
        return {
          kind: 'invalid',
          code: 'INSTALLATION_CHANGED',
          message: 'Publication belongs to a prior installation',
        };
      const existing = await core.configs.getCurrentPublication(actor.tenantShopId, data.configId);
      if (existing?.operationId === revisionId && unpreparedAbandoned(existing))
        return { kind: 'accepted', revisionId, state: 'ABANDONED_RESTORED' };
      // It finished, and a method price saved since gave the product a newer version: the answer stays the same.
      if (existing && existing.operationId !== revisionId && existing.requestKey === data.idempotencyKey)
        return { kind: 'accepted', revisionId, state: 'ACTIVE' };
      if (existing && existing.operationId !== revisionId && existing.phase !== 'active')
        return { kind: 'conflict', message: 'A newer publication request exists' };
      const beforeRecovery = resendWhenSessionEnds(actor, revisionId);
      if (beforeRecovery) return beforeRecovery;
      if (
        !input.activation &&
        existing &&
        existing.operationId === revisionId &&
        ['active', 'activation-pending', 'conflict', 'operator-hold'].includes(existing.phase)
      ) {
        const recorded = await core.configs.getConfig(actor.tenantShopId, data.configId);
        return {
          kind: 'accepted',
          revisionId,
          state: projectActivationPublicationState({
            phase: existing.phase,
            effectiveOperationId: recorded?.effectiveOperationId ?? null,
            operationId: revisionId,
            activationKind: existing.activationKind,
            reconciliationKind: existing.reconciliationKind,
            operationStatus: existing.status,
          }),
        };
      }
      let stillEligible = TAKE_OFF_ALLOWED;
      if (mode === 'required') {
        const immutableDraft = await recordedDraft(actor, data.configId, revisionId, requestShopCurrency);
        if (!immutableDraft)
          return {
            kind: 'invalid',
            code: 'SHOP_CURRENCY_CHANGED',
            message: 'Shop currency changed. Reload and review the draft.',
          };
        stillEligible = () => eligible(immutableDraft);
      }
      const currentEligibility = await stillEligible();
      if (!currentEligibility.allowed)
        return {
          kind: 'invalid',
          code: currentEligibility.code ?? 'PLAN_FEATURE_REQUIRED',
          message: currentEligibility.reason ?? 'Publication feature unavailable',
        };
      await current(actor);
      const publication = input.publication(actor);
      let prepared: Awaited<ReturnType<typeof publication.prepare>>;
      try {
        prepared = await publicationStage('publication-prepare', () =>
          publication.prepare({
            shopId: actor.tenantShopId,
            configId: data.configId,
            revisionId,
            operationId: revisionId,
            mode,
          }),
        );
      } catch (error) {
        // Nothing was journaled or written; the unprepared request lapses (spec §6.2) and a retry
        // is refused the same way until support reconciles the product's fields (spec §5.5).
        if (error instanceof PublicationAnchorConflictError)
          return {
            kind: 'invalid',
            code: 'PUBLICATION_ANCHOR_CONFLICT',
            message: "This product's Insignia fields in Shopify need support before it can be published.",
          };
        throw error;
      }
      // Undone, and a method price saved since gave the product a newer version, so it was not found above.
      if (prepared.phase === 'abandoned') return { kind: 'accepted', revisionId, state: 'ABANDONED_RESTORED' };
      const outcome = await advancePublish(actor, {
        configId: data.configId,
        revisionId,
        eligible: stillEligible,
        publication,
        prepared,
      });
      // A method price saved meanwhile goes live now; when this fails, the worker does it within a minute.
      if (outcome.kind === 'accepted' && outcome.state === 'ACTIVE')
        await core.livePrices.settle(actor.tenantShopId, data.configId).catch(() => {});
      return outcome;
    },
  };
  return {
    ...service,
    /** #468: a step the ending session cut short (a write its pre-dispatch check refused, an expired
     * command lock, a release collection that reached the session deadline) dispatched nothing new;
     * the request is resent with a new session. Any other failure, or one with session time left,
     * is reported as before; a resend re-authenticates, so a genuine denial is reported then. */
    async publish(actor: Actor, productId: string, data: Parameters<typeof service.publish>[2]): Promise<Outcome> {
      try {
        return await service.publish(actor, productId, data);
      } catch (error) {
        if (error instanceof ProductFieldsFencedError)
          return {
            kind: 'invalid',
            code: 'STORE_PREPARING',
            readyAt: error.until.toISOString(),
            noEffect: true,
            message: 'Insignia is still preparing this product. Publish again shortly.',
          };
        const resend = resendWhenSessionEnds(actor);
        if (!resend) throw error;
        const receipt = await core.commands.lookup(publishCommand(actor, productId, data)).catch(() => null);
        const committed =
          receipt?.status === 'completed'
            ? /^([a-f0-9-]{36}):(?:required|optional)$/.exec(receipt.resultRef ?? '')
            : null;
        return committed?.[1] ? { ...resend, revisionId: committed[1] } : resend;
      } finally {
        // #656 O3: nothing the request read ahead outlives it, whatever its outcome. A publish that ended
        // before capture (a conflict, an invalid draft, a changed currency, a denial) stops its preview reads.
        data.readAhead?.abort();
        await data.readAhead?.settled;
      }
    },
  };
}
