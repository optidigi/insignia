import { createHash, randomUUID } from 'node:crypto';
import {
  type AcceptedQuoteResult,
  type ArtworkScope,
  acceptQuote,
  assertSupportedCurrency,
  BuyerAcceptanceDeclinedError,
  BuyerRejectedError,
  type CurrencyConversion,
  companyContext,
  localDay,
  materialHash,
  normalizeMarketId,
  proposeQuote,
  QUOTE_VALID_DAYS_AFTER,
  type QuoteAuthorityPorts,
  type QuoteReadinessObservation,
  type QuoteRenewalStore,
  type QuoteRequest,
  quoteRequestDigest,
  renewQuote,
  surchargeConversion,
} from '@insignia/application';
import {
  currencyExponent,
  decodeLineCarrierV3,
  type HeaderV3,
  LINE_ATTRIBUTE,
  PREFIX_V3_CHARS,
} from '@insignia/cart-authorization';
import {
  BUYER_CART_CAPACITY,
  type BUYER_CART_ITEM_STATES,
  type BuyerDesired,
  type BuyerDesiredGroup,
  BuyerDesiredGroupsSchema,
  type BuyerDraftGroup,
  BuyerDraftGroupSchema,
  type BuyerProposalRequest,
  buyerCartCapacityExceeded,
  PublishedConfigSchema,
} from '@insignia/contracts';
import { type BuyerScope, BuyerStateError, type DurableCore, sha256CanonicalJson } from '@insignia/database';
import {
  canonicalDesignIdentity,
  convertMinor,
  normalizeCustomizationGroups,
  parseMinor,
  validateCustomizationDraft,
  validateLeanConfig,
} from '@insignia/domain';
import { describeUnexpectedError, type EligibilityFailureDiagnostic } from '@insignia/observability';
import type { GeometryV1 } from '@insignia/visualizer/geometry';
import type { ActiveShopLookup, createArtworkGuestAuthority } from '../artwork/guest.ts';
import { buyerGeometry } from '../merchant-preview/geometry.ts';
import type { FrozenPreviewReader } from '../merchant-preview/read.ts';
import { publicSelectedSetup } from '../merchant-preview/selected-public.ts';
import { createConfigCache } from './config-cache.ts';
import { noteCache, proposalStage } from './diagnostics.ts';
import { draftCompatibility } from './draft-compatibility.ts';
import { createEligibilityCache } from './eligibility-cache.ts';
import { createMarketRequestBudget, type MarketRequestBudget } from './market-availability.ts';
import { validateBuyerProductionPositions } from './production-position.ts';
import { createRevisionReads } from './revision-cache.ts';

class BuyerPrecommitReviewError extends BuyerRejectedError {
  constructor() {
    super('REVIEW_REQUIRED');
  }
}

type GuestAuthority = ReturnType<typeof createArtworkGuestAuthority>;
/** Proposal lifetime; acceptance after it requires a new proposal. */
const PROPOSAL_TTL_MS = 300000;
/** Buyers count as active (release evidence kept warm) for five minutes after a proposal (owner, 11 Nov 2026). */
const RELEASE_ACTIVITY_MS = 300_000;
/** A renewal names no company: its location comes from the accepted quote. */
type BuyerProposal = BuyerDesired & Pick<BuyerProposalRequest, 'company'>;
type Bucket = { variantId: string; quantity: number; properties: Record<string, string> };
type ObservedLine = {
  key: string;
  variantId: string;
  quantity: number;
  properties: Record<string, unknown>;
  sellingPlan: string | null;
};
/** A line of the previous protocol. Checkout refuses the whole cart for it (cart-validation, `legacy`). */
const LEGACY_MEMBER_ATTRIBUTE = '_insignia_member_v2';
/**
 * Eligibility reads (cache misses) in flight across all requests of this process. The buyer pool has ten
 * connections; concurrent batched requests queue here instead of taking all of them.
 */
const ELIGIBILITY_READS = 4;
/**
 * At most `limit` calls of the returned function run at once; the others wait in call order. A call whose `signal`
 * has aborted by its turn does not run (it rejects with the signal's reason) and frees its slot at once.
 */
function createLimit(limit: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
/**
 * `map` over `items` with at most `limit` calls in flight, in order. A call that throws leaves its item out and is
 * counted; no item starts once `signal` is aborted. Answers keep the order of `items`.
 */
async function mapSettled<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  map: (item: T) => Promise<R>,
): Promise<{ values: R[]; failures: unknown[] }> {
  const results: ({ value: R } | undefined)[] = new Array(items.length);
  const failures: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) {
      const index = next++;
      try {
        results[index] = { value: await map(items[index] as T) };
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return { values: results.flatMap((result) => (result ? [result.value] : [])), failures };
}
const notFound = (): never => {
  throw new BuyerStateError('NOT_FOUND');
};
/** Whether the page showed this price. Its hundredths can't hold a third decimal (KWD 1.505), so there less than one
 * hundredth apart is the same, as in the storefront's cart. The quote is always Shopify's exact price. */
const wasShown = (shown: string | undefined, minor: string, exponent: number) => {
  if (shown === undefined) return false;
  const apart = BigInt(shown) - BigInt(minor);
  return exponent === 3 ? apart > -10n && apart < 10n : apart === 0n;
};
const review = (): never => {
  throw new BuyerRejectedError('REVIEW_REQUIRED');
};
const desired = (request: QuoteRequest): BuyerDesiredGroup[] =>
  request.groups.map(({ group }) => {
    const { shopId: _shop, version: _version, ...value } = group;
    return value;
  });
/** One cart bucket per economics line, in quote-global line order, carrying only its v3 line carrier.
 * A replayed pre-cutover (v2) acceptance has no v3 carriers: the buyer reviews again instead. */
function buckets(result: AcceptedQuoteResult): Bucket[] {
  if (result.authorization.envelopeCarrier.length !== PREFIX_V3_CHARS) return review();
  return result.quote.economics.lines.map((line, i) => {
    const member = result.authorization.members[i];
    if (!member || member.lineIndex !== i || !member.carrier.startsWith(result.authorization.envelopeCarrier))
      return review();
    return {
      variantId: line.variantId,
      quantity: line.quantity,
      properties: { [LINE_ATTRIBUTE]: member.carrier },
    };
  });
}
/** Quantity is not signed in v3, so the confirmation fingerprint covers only variants and carriers. */
function vectorHash(vector: readonly Bucket[]): string {
  if (vector.some((v) => typeof v.properties[LINE_ATTRIBUTE] !== 'string')) return review();
  return sha256CanonicalJson(vector.map((v) => `${v.variantId}\0${String(v.properties[LINE_ATTRIBUTE])}`).sort());
}
/** `renewalStore` defaults to the core's; production runs its signing fence in the SELECT-only context. */
type BuyerQuotePorts = QuoteAuthorityPorts & { renewalStore?: QuoteRenewalStore };

// Keep the issuance guard private to the server through the final HTTP handoff.
const responseIssuance = new WeakMap<object, () => void>();
export function buyerResponseIssuanceGuard(body: unknown) {
  if (body && typeof body === 'object') return responseIssuance.get(body);
}

/** Server authority is injected once; client amounts, shop IDs and resource keys are never accepted. */
export function createBuyerServices(input: {
  core: DurableCore;
  guest: GuestAuthority;
  presentationAccess?(scope: { shopId: string; installationGeneration: string; productId: string }): Promise<{
    allowed: boolean;
    /** Not allowed, and certainly because of the plan: the shop's button may say "Unavailable" (#1332). */
    notInPlan?: boolean;
    allowsDeferredArtwork: boolean;
  }>;
  ports(scope: ArtworkScope): BuyerQuotePorts;
  catalog(
    scope: { shopId: string; installationGeneration: string },
    productId: string,
    context?: { country: string },
  ): Promise<{
    title?: string;
    /** Only when checkout can sell at a company's own prices. */
    handle?: string;
    currency?: string;
    variants: {
      id: string;
      label: string;
      available: boolean;
      selectedOptions?: { name: string; value: string; swatch?: { color: string } }[];
      baseUnitMinor?: string;
    }[];
    imageUrls: Record<string, string>;
    /** How Shopify converted these variants' prices, where that shows. */
    conversions?: readonly (CurrencyConversion | undefined)[];
  }>;
  /** The conversions other products of the store show in this country. */
  storeConversions: QuoteAuthorityPorts['catalog']['resolveStoreConversions'];
  /** Late readiness only; full catalog remains the presentation/restore contract. With the buyer's country it
   * answers for that country's Market when Shopify can (#962), otherwise shop-wide. `marketBudget` bounds the
   * Market reads of all products in one stock check. */
  availability?(
    scope: { shopId: string; installationGeneration: string },
    productId: string,
    variantIds: readonly string[],
    context?: { country: string; marketBudget?: MarketRequestBudget },
  ): Promise<{ variants: readonly { id: string; available: boolean }[] }>;
  previewImages?: FrozenPreviewReader;
  /** Background release-evidence refresh hint; never awaited and never issuance authority. */
  releaseRefresh?(scope: { shopId: string; installationGeneration: string }, activeUntil: Date): void;
  /** Keyed hash of the trusted visitor address, or null when none is available (fail open). */
  visitorKey?(request: Request): Uint8Array | null;
  /** Some products of a batched eligibility request could not be read; data-free (no shop or product ids). */
  recordEligibilityFailure?(failure: EligibilityFailureDiagnostic): void;
  clock?: () => Date;
}) {
  const clock = input.clock ?? (() => new Date()),
    store = input.core.buyers;
  type CatalogView = Awaited<ReturnType<typeof input.catalog>>;
  type Wording = Awaited<ReturnType<DurableCore['preferences']['readWording']>>;
  const revisions = createRevisionReads(input.core.configs, () => +clock());
  const configCache = createConfigCache<{
    catalog: CatalogView;
    wording: Wording | undefined;
    conversion: Awaited<ReturnType<typeof surchargeConversion>>;
  }>(() => +clock());
  const eligibilityCache = createEligibilityCache<NonNullable<Awaited<ReturnType<ActiveShopLookup>>>>(() => +clock());
  const eligibilityReads = createLimit(ELIGIBILITY_READS);
  const binding = (scope: BuyerScope, ports = input.ports({ ...scope, kind: 'guest' })) => {
    const value = ports.artwork.replayBinding?.(scope);
    if (!value || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Resource authority missing');
    return value;
  };
  const requestFor = (scope: BuyerScope, body: BuyerProposal, key: string): QuoteRequest => ({
    shopId: scope.shopId,
    installationGeneration: scope.installationGeneration,
    idempotencyKey: key,
    country: body.country,
    marketId: body.marketId,
    ...companyContext({ companyLocationId: body.company?.locationId }),
    capacity: body.capacity,
    groups: body.groups.map((group) => ({
      group: { ...group, version: 'm2-customization-group-v1', shopId: scope.shopId },
    })),
  });
  function validatePositions(scope: BuyerScope, groups: BuyerDesiredGroup[]) {
    return validateBuyerProductionPositions(groups, {
      presentation: (revisionId) => revisions.getRevisionPresentation(scope.shopId, revisionId),
      geometry: (revisionId) => revisions.getRevisionGeometry(scope.shopId, revisionId),
      artwork: (assetId) => input.core.artwork.get({ ...scope, kind: 'guest' }, assetId),
      now: clock,
    });
  }
  async function assertAvailable(scope: BuyerScope, groups: BuyerDesiredGroup[], country: string) {
    const marketBudget = createMarketRequestBudget();
    for (const productId of new Set(groups.map((group) => group.productId))) {
      const selectedIds = [
        ...new Set(
          groups
            .filter((group) => group.productId === productId)
            .flatMap((group) => group.variants.map((variant) => variant.variantId)),
        ),
      ];
      const current = input.availability
        ? await input.availability(scope, productId, selectedIds, { country, marketBudget })
        : await input.catalog(scope, productId);
      const available = new Map(current.variants.map((variant) => [variant.id, variant.available]));
      if (
        current.variants.length === available.size &&
        groups
          .filter((group) => group.productId === productId)
          .some((group) => group.variants.some((variant) => available.get(variant.variantId) === false))
      )
        throw new BuyerPrecommitReviewError();
      // A variant missing from the product was deleted: the buyer chooses another one.
      if (current.variants.length === available.size && selectedIds.some((variantId) => !available.has(variantId)))
        throw new BuyerRejectedError('PRODUCT_UNAVAILABLE', 'selected variant no longer exists');
      if (
        current.variants.length !== available.size ||
        groups
          .filter((group) => group.productId === productId)
          .some((group) => group.variants.some((variant) => available.get(variant.variantId) !== true))
      )
        return review();
    }
  }
  /** Settle both started branches; stock denial retains precedence over readiness failure. */
  async function stockFirst<T>(stock: Promise<void>, other: Promise<T>): Promise<T> {
    const [stocked, result] = await Promise.allSettled([stock, other]);
    if (stocked.status === 'rejected') throw stocked.reason;
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  }
  function checkedPorts(scope: BuyerScope, groups: BuyerDesiredGroup[], country: string): BuyerQuotePorts {
    const ports = input.ports({ ...scope, kind: 'guest' });
    const observe = async (target: {
      quote: Parameters<QuoteAuthorityPorts['readiness']['assertReady']>[0]['quote'];
    }) => {
      const observation: QuoteReadinessObservation = ports.readiness.observe
        ? await ports.readiness.observe(target)
        : { assertCurrent: () => ports.readiness.assertReady(target) };
      return { assertCurrent: () => proposalStage('current-readiness', () => observation.assertCurrent()) };
    };
    return {
      ...ports,
      readiness: {
        // One complete check at once, serial after stock.
        async assertReady(target) {
          await proposalStage('positions', () => validatePositions(scope, groups));
          await proposalStage('availability', () => assertAvailable(scope, groups, country));
          await proposalStage('current-readiness', () => ports.readiness.assertReady(target));
        },
        // Acceptance and renewal: stock and provider readiness are observed before the signing fence.
        // Acceptance relies on its proposal's position validation for this design and immutable revision
        // (renewal re-validates); the artwork usability read still re-checks artwork state and lifetime.
        observe: (target) =>
          stockFirst(
            proposalStage('availability', () => assertAvailable(scope, groups, country)),
            proposalStage('readiness-observe', () => observe(target)),
          ),
      },
    };
  }
  async function privateUntil(scope: BuyerScope, groups: BuyerDesiredGroup[]) {
    const session = await store.getSession(scope, clock());
    if (!session) return notFound();
    let until = +session.expiresAt;
    for (const group of groups)
      for (const placement of group.design.placements) {
        if (placement.artwork.kind !== 'revision') continue;
        const asset = await input.core.artwork.get({ ...scope, kind: 'guest' }, placement.artwork.revisionId);
        if (!asset || asset.state !== 'USABLE' || +asset.expiresAt <= +clock())
          throw new BuyerRejectedError('ARTWORK_EXPIRED');
        until = Math.min(until, +asset.expiresAt);
      }
    return new Date(until);
  }
  function issuanceGuard({ persistenceDeadline, provisionalIssuanceExpiresAt }: AcceptedQuoteResult) {
    if (persistenceDeadline) return () => persistenceDeadline.assertOpen();
    if (provisionalIssuanceExpiresAt)
      return () => {
        if (!(+clock() < +provisionalIssuanceExpiresAt))
          throw new BuyerRejectedError('UNSUPPORTED_MARKET', 'Provisional quote issuance window is closed');
      };
  }
  async function accepted(
    scope: BuyerScope,
    result: AcceptedQuoteResult,
    request: QuoteRequest,
    command: { kind: 'accept' | 'renew'; key: string; requestDigest: string },
    assertIssuanceOpen = issuanceGuard(result),
  ) {
    assertIssuanceOpen?.();
    const vector = buckets(result);
    const { applicationId } = await store.finishApplication(scope, {
      ...command,
      id: randomUUID(),
      quoteId: result.quote.quoteId,
      ownerBinding: binding(scope),
      expectedFingerprint: vectorHash(vector),
      now: clock(),
      ...(assertIssuanceOpen && { assertIssuanceOpen }),
    });
    const response = {
      quoteId: result.quote.quoteId,
      setId: result.authorization.setId,
      validThroughDay: result.authorization.validThroughDay,
      applicationId,
      buckets: vector,
      desired: desired(request),
    };
    if (assertIssuanceOpen) {
      assertIssuanceOpen();
      responseIssuance.set(response, assertIssuanceOpen);
    }
    return response;
  }
  /**
   * Whether checkout certainly rejects a line this session does not own (#340, #371): the Functions' own
   * rules applied to the line's signed header and the shop's current public state (authorization identity,
   * key registry, local day). Never whether its set exists or whose it is, so the answer is no oracle.
   */
  async function checkoutRejects(scope: BuyerScope, header: HeaderV3): Promise<boolean> {
    // The earliest local day anywhere (UTC-12) needs no shop state.
    const earliestDay = Math.floor((+clock() - 12 * 3600000) / 86400000);
    if (earliestDay > header.validThroughDay) return true;
    const current = await input.core.tenants.getActiveAuthorizationScope({
      shopId: scope.shopId,
      installationGeneration: scope.installationGeneration,
    });
    if (!current) return false;
    if (
      header.generationHex !== current.authorizationGeneration.replaceAll('-', '') ||
      header.epoch !== current.authorizationEpoch
    )
      return true;
    const keys = await input.core.signingKeys.list({
      shopId: current.shopId,
      installationGeneration: current.installationGeneration,
      authorizationGeneration: current.authorizationGeneration,
      authorizationEpoch: current.authorizationEpoch,
    });
    const key = keys.find((value) => value.id === header.keyId);
    if (!key || key.state === 'revoked' || key.state === 'destroyed') return true;
    // The shop's own day; without a fresh shop context only what is past at UTC-12 is certain.
    const timezone = await input
      .ports({ ...scope, kind: 'guest' })
      .shop.getContext({
        shopId: current.shopId,
        installationGeneration: current.installationGeneration,
        shopifyShopGid: `gid://shopify/Shop/${current.shopifyShopId}`,
        authorizationGeneration: current.authorizationGeneration,
        authorizationEpoch: current.authorizationEpoch,
      })
      .then(
        (context) => context.timezone,
        () => null,
      );
    if (timezone === null) return earliestDay > key.lastDay;
    const day = localDay(clock(), timezone).ordinal;
    return day > header.validThroughDay || day < key.firstDay || day > key.lastDay;
  }
  type OwnedSet = NonNullable<Awaited<ReturnType<typeof store.getOwnedSet>>>;
  /** A line's signed parts, or null when it carries none that can be read. */
  function signedLine(line: ObservedLine) {
    try {
      const decoded = decodeLineCarrierV3(line.properties[LINE_ATTRIBUTE]);
      const uuid = (hex: string) =>
        `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      return { ...decoded, quoteId: uuid(decoded.header.quoteHex), setId: uuid(decoded.header.setHex) };
    } catch {
      return null;
    }
  }
  type SignedLine = NonNullable<ReturnType<typeof signedLine>>;
  const ownedSet = (scope: BuyerScope, { quoteId, setId }: SignedLine) =>
    store.getOwnedSet(scope, { quoteId, setId, ownerBinding: binding(scope), now: clock() });
  /** The accepted design a line of an owned set belongs to; null when the line isn't as it was signed. */
  async function lineDesign(scope: BuyerScope, owned: OwnedSet, { prefix, record }: SignedLine, line: ObservedLine) {
    // Every line carries its index's stored carrier on the signed variant. A discount may split one signed
    // line into several cart lines (CART-LINE-V3.md, split lines): they repeat that same carrier, and their
    // quantities add up below. A different carrier or variant on an index reviews here.
    if (
      owned.authorization.envelopeCarrier !== prefix ||
      owned.authorization.members[record.index]?.carrier !== line.properties[LINE_ATTRIBUTE] ||
      record.variantId !== line.variantId
    )
      return null;
    const economicLine = owned.quote.economics.lines[record.index];
    if (!economicLine) return null;
    const request = owned.request as QuoteRequest;
    const candidates = request.groups.filter((v) => v.group.productId === economicLine.productId).map((v) => v.group);
    const published = await revisions.getValidatedPublishedRevision(scope.shopId, economicLine.configRevisionId);
    if (!published) return null;
    // Match exact canonical design; observed cart quantities are the buyer's current choice.
    const normalized = normalizeCustomizationGroups(candidates, [
      published.publishedValue as Parameters<typeof normalizeCustomizationGroups>[1][number],
    ]);
    const key = economicLine.canonicalIdentitySha256;
    const found = normalized.find((v) => inputIdentityHash(v.canonicalIdentity) === key);
    if (!found) return null;
    const { canonicalIdentity: _identity, shopId: _shop, version: _version, ...group } = found;
    return { key, group };
  }
  /** Adds observed lines up to one group per design. */
  function observedGroups() {
    const indexes = new Map<string, number>(),
      groups: BuyerDesiredGroup[] = [];
    return {
      groups,
      add({ key, group: raw }: { key: string; group: BuyerDesiredGroup }, line: ObservedLine): number {
        const index = indexes.get(key) ?? groups.length;
        const group = groups[index] ?? { ...raw, variants: [] };
        groups[index] = group;
        indexes.set(key, index);
        const variant = group.variants.find((v) => v.variantId === line.variantId);
        if (variant) variant.quantity += line.quantity;
        else group.variants.push({ variantId: line.variantId, quantity: line.quantity });
        return index;
      },
    };
  }
  async function productTitles(scope: BuyerScope, groups: readonly BuyerDesiredGroup[]) {
    const labels: Record<string, string> = {};
    for (const group of groups) {
      const presentation = await revisions.getRevisionPresentation(scope.shopId, group.configRevisionId);
      const title = presentation?.selectedSetup?.product.title;
      if (title?.trim()) labels[group.productId] = title;
    }
    return Object.keys(labels).length ? { labels } : {};
  }
  /** Whether the uploaded artwork of these designs lasts as long as prices signed today (accept-quote.ts). */
  async function artworkLasts(scope: BuyerScope, groups: readonly BuyerDesiredGroup[], shopTimezone: string) {
    const ids = groups.flatMap(({ design }) =>
      design.placements.flatMap(({ artwork }) => (artwork.kind === 'revision' ? [artwork.revisionId] : [])),
    );
    const choices = [...new Set(ids)].map((id) => ({ kind: 'revision' as const, id }));
    if (!choices.length) return true;
    const { shopId, installationGeneration } = scope;
    const statuses = await input
      .ports({ ...scope, kind: 'guest' })
      .artwork.readUsability({ shopId, installationGeneration, shopTimezone, choices });
    const lastDay = localDay(clock(), shopTimezone).ordinal + QUOTE_VALID_DAYS_AFTER;
    return statuses.every(
      ({ status, lastFullyUsableLocalDay }) => status === 'usable' && lastFullyUsableLocalDay >= lastDay,
    );
  }
  /** Whether this session can sign a design again on the product as it is now. Stock and price are the browser's to ask. */
  async function signable(scope: BuyerScope, group: BuyerDesiredGroup, shopTimezone: string) {
    if (!(await artworkLasts(scope, [group], shopTimezone))) return 'artwork';
    const current = (await input.core.acceptedQuotes.getEffective(scope.shopId, group.productId))?.config;
    if (!current || !['current', 'publication-changed'].includes(draftCompatibility(scope.shopId, group, current)))
      return 'unsure';
    try {
      await validatePositions(scope, [
        { ...group, configRevisionId: current.revisionId, revisionContentHash: current.revisionContentHash },
      ]);
    } catch (error) {
      if (error instanceof BuyerRejectedError) return 'unsure';
      throw error;
    }
    return 'sign';
  }
  return {
    guest: input.guest,
    store,
    clock,
    async eligibility(request: Request) {
      // Only a signed proxy request for an active installation gets an answer; an
      // unknown shop stays 404. A product without an effective required
      // publication is an ordinary product, an expected answer rather than an
      // error, so storefront pages that list such products log nothing.
      // Presentation hints never grant purchase authority. The shop read and the answer are reused for
      // at most 5 s (eligibility-cache.ts); nothing else reads this cache, and proposal and acceptance
      // re-read the effective publication.
      // A read may wait for one of the ELIGIBILITY_READS slots; that wait counts against its 5 s reuse. A batch
      // passes its request's signal: a read every asking request has abandoned is skipped when its turn comes.
      const configured = (
        scope: { shopId: string; installationGeneration: string; productId: string },
        signal?: AbortSignal,
      ) =>
        eligibilityCache.configured(
          scope,
          (abandoned) =>
            eligibilityReads(abandoned, async () => {
              const revision = await input.core.acceptedQuotes.getEffective(scope.shopId, scope.productId);
              if (!revision) return false;
              const geometry = await revisions.getRevisionGeometry(scope.shopId, revision.config.revisionId);
              return geometry?.mode === 'required';
            }),
          signal,
        );
      // One page's products in one request (`productIds`): the same checks and cached answers. A product whose read
      // fails is left out of `products` (the storefront treats a missing answer as unknown, never as ordinary), so
      // one bad product cannot hide Customize on the whole page; only when every product fails does the request.
      // Once the buyer has gone (the request is aborted) no further product starts, and a queued read no other
      // request shares is skipped. A batch that has gone before any answer ends as cancelled, which is not logged.
      if (new URL(request.url).searchParams.has('productIds')) {
        const scope = await input.guest.resolveShopProducts(request, eligibilityCache.shop);
        if (!scope) return notFound();
        const { values: products, failures } = await mapSettled(
          scope.productIds,
          ELIGIBILITY_READS,
          request.signal,
          async (productId) => ({ productId, configured: await configured({ ...scope, productId }, request.signal) }),
        );
        if (request.signal.aborted) {
          if (products.length === 0) throw request.signal.reason;
          return { products };
        }
        if (products.length === 0) throw failures[0] ?? new Error('Eligibility unanswered');
        if (failures.length > 0)
          try {
            input.recordEligibilityFailure?.({
              ...describeUnexpectedError(failures[0]),
              failedProducts: failures.length,
              products: scope.productIds.length,
            });
          } catch {
            /* Diagnostics cannot change the answer. */
          }
        return { products };
      }
      const scope = await input.guest.resolveShop(request, eligibilityCache.shop);
      if (!scope) return notFound();
      return { productId: scope.productId, configured: await configured(scope) };
    },
    async config(request: Request) {
      const scope = await proposalStage('tenant', () => input.guest.resolve(request));
      if (!scope) return notFound();
      const revision = await proposalStage('revision', () =>
        input.core.acceptedQuotes.getEffective(scope.shopId, scope.productId),
      );
      if (!revision) return notFound();
      const [geometryRecord, presentation] = await proposalStage('revision', () =>
        Promise.all([
          revisions.getRevisionGeometry(scope.shopId, revision.config.revisionId),
          revisions.getRevisionPresentation(scope.shopId, revision.config.revisionId),
        ]),
      );
      if (!geometryRecord || !presentation) throw new Error('Published presentation missing');
      const geometry = buyerGeometry(geometryRecord.value as GeometryV1),
        config = revision.config;
      const params = new URL(request.url).searchParams;
      const country = params.get('country');
      const rawMarketId = params.get('marketId');
      let marketId: string | undefined;
      if (rawMarketId !== null) {
        try {
          marketId = normalizeMarketId(rawMarketId);
        } catch {
          throw new BuyerRejectedError('UNSUPPORTED_MARKET', 'Storefront Market is unavailable', undefined, {
            reason: 'STOREFRONT_MARKET_UNAVAILABLE',
          });
        }
      }
      const contextual = !!country && /^[A-Z]{2}$/.test(country);
      const company = params.has('company');
      if ((presentation.selectedSetup || marketId) && !contextual)
        throw new BuyerRejectedError('COUNTRY_REQUIRED', 'Country context required');
      // Selection reads complete published/contextual facts. Purchase authority is
      // checked by proposal/acceptance, not by opening the editor. Provider reads are reused for
      // 30 s per exact revision and country; proposal and acceptance re-check and re-price.
      const access = await input.presentationAccess?.(scope);
      if (access && !access.allowed)
        throw new BuyerRejectedError(
          'ENTITLEMENT_DENIED',
          'This product is unavailable for new customization',
          access.notInPlan ? 'NOT_IN_PLAN' : undefined,
        );
      const allowsDeferredArtwork = access?.allowsDeferredArtwork !== false;
      const loaded = await configCache.read(
        scope.shopId,
        [
          scope.installationGeneration,
          scope.productId,
          config.revisionId,
          config.revisionContentHash,
          country ?? '',
          marketId ?? '',
          company ? 'company' : '',
        ],
        async () => {
          const catalog = await proposalStage('variant', () =>
            input.catalog(scope, scope.productId, country ? { country } : undefined),
          );
          let conversion: Awaited<ReturnType<typeof surchargeConversion>> = null;
          // The country decides the currency; the Market ID only names a refusal in the log, and older assets omit it.
          if (contextual && catalog.currency) {
            const currencies = {
              shopCurrency: config.shopCurrency,
              presentment: catalog.currency,
              ...(marketId ? { marketId } : {}),
            };
            assertSupportedCurrency(currencies);
            // The rate is read with the prices, so it is reused with them: for this country and for 30 s. A company's
            // quote only takes the store-wide rate, so without that one it is refused here, before the Designer opens.
            conversion = await proposalStage('variant', () =>
              surchargeConversion(currencies, company ? [] : (catalog.conversions ?? []), () =>
                input.storeConversions({
                  shopId: scope.shopId,
                  installationGeneration: scope.installationGeneration,
                  context: { country },
                }),
              ),
            );
          }
          const wording = contextual
            ? await proposalStage('presentation', () =>
                input.core.transactions.run((tx) => input.core.preferences.readWording(tx, scope)),
              )
            : undefined;
          // Only a result whose installation and publication stayed current is reused.
          const current = await proposalStage('tenant', () => input.guest.resolve(request));
          if (
            !current ||
            current.shopId !== scope.shopId ||
            current.installationGeneration !== scope.installationGeneration ||
            current.productId !== scope.productId
          )
            return notFound();
          return { catalog, wording, conversion };
        },
      );
      if (!loaded) throw new BuyerStateError('RATE_LIMITED');
      noteCache(loaded.cache);
      const { catalog, wording, conversion } = loaded.value;
      if (catalog.variants.length > 250 || catalog.variants.some((v) => !/^[1-9][0-9]{0,19}$/.test(v.id)))
        throw new Error('Catalog boundary unavailable');
      const label = (kind: keyof typeof presentation.labels, id: string) => {
        const value = presentation.labels[kind]?.[id];
        return typeof value === 'string' ? value : id;
      };
      // Presigned preview URLs live 60 s, so they are issued per request, never cached.
      const imageUrls = input.previewImages
        ? await proposalStage('presentation', () =>
            input.previewImages!(scope, { productId: scope.productId, revisionId: config.revisionId, geometry }),
          )
        : contextual
          ? {}
          : catalog.imageUrls;
      const selected = presentation.selectedSetup;
      // Older readers can omit country and still receive the retained canonical DTO.
      // Editable financial metadata requires actual contextual catalogue facts, independently of authoring sidecars.
      let editable:
        | {
            shopCurrency: string;
            decorationPrices: { placementId: string; methodId: string; stepId: string; minor: string }[];
          }
        | undefined;
      // The Designer gets every amount in the shopper's currency and never converts one itself.
      const currency = catalog.currency;
      const exponent = currencyExponent(currency ?? '');
      const shopExponent = currencyExponent(config.shopCurrency);
      const optionNames = catalog.variants[0]?.selectedOptions?.map((option) => option.name) ?? [];
      if (
        contextual &&
        currency !== undefined &&
        exponent !== undefined &&
        shopExponent !== undefined &&
        (currency === config.shopCurrency || conversion) &&
        optionNames.length > 0 &&
        optionNames.length <= 3 &&
        new Set(optionNames).size === optionNames.length &&
        catalog.variants.every(
          (variant) =>
            Array.isArray(variant.selectedOptions) &&
            variant.selectedOptions.length === optionNames.length &&
            new Set(variant.selectedOptions.map((option) => option.name)).size === optionNames.length &&
            optionNames.every((name) =>
              variant.selectedOptions?.some((option) => option.name === name && !!option.value.trim()),
            ) &&
            typeof variant.baseUnitMinor === 'string' &&
            /^(0|[1-9][0-9]{0,19})$/.test(variant.baseUnitMinor),
        )
      ) {
        try {
          const cells = new Set<string>();
          const decorationPrices = validateLeanConfig(config).pricingRules.map((rule) => {
            if (rule.scope.kind !== 'step' || !rule.scope.methodId || rule.rate.kind !== 'fixed')
              throw new Error('Unsupported published price');
            const identity = JSON.stringify([rule.scope.placementId, rule.scope.methodId, rule.scope.stepId]);
            if (cells.has(identity)) throw new Error('Ambiguous published price cell');
            cells.add(identity);
            const minor = parseMinor(rule.rate.amount.shopDecimal, shopExponent);
            return {
              placementId: rule.scope.placementId,
              methodId: rule.scope.methodId,
              stepId: rule.scope.stepId,
              minor: (conversion ? convertMinor(minor, conversion, shopExponent, exponent) : minor).toString(),
            };
          });
          editable = { shopCurrency: currency, decorationPrices };
        } catch {
          // Historical setup/tier/override/multiplicity or ambiguous rules remain readable; new UI repairs them.
        }
      }
      const title = catalog.title ?? selected?.product.title;
      if (contextual && !wording) throw new Error('Customer wording unavailable');
      return {
        ...(selected
          ? { selectedSetup: publicSelectedSetup(selected, geometry, imageUrls, allowsDeferredArtwork) }
          : {}),
        ...(contextual
          ? { wording, ...(typeof title === 'string' && title.trim() && title.length <= 256 ? { title } : {}) }
          : {}),
        ...editable,
        version: 'm7-config-v1',
        productId: scope.productId,
        // Where the storefront reads a company's own garment prices, in the company's own session. Only on request: a page
        // from before company prices refuses a config with a field it doesn't know.
        ...(company && catalog.handle !== undefined && { handle: catalog.handle }),
        revisionId: config.revisionId,
        contentHash: config.revisionContentHash,
        methods: config.methods.map((v) => ({ id: v.id, label: label('methods', v.id) })),
        placements: config.placements.map((v) => ({
          ...v,
          logoLaterAllowed: v.logoLaterAllowed && allowsDeferredArtwork,
          label: label('placements', v.id),
        })),
        steps: geometry.steps.map((v) => ({ id: v.id, label: label('steps', v.id) })),
        options: config.productionOptions.map((v) => ({
          id: v.id,
          label: label('options', v.id),
          values: v.allowedValueIds.map((id) => ({ id, label: presentation.labels.values?.[v.id]?.[id] ?? id })),
        })),
        variants: catalog.variants,
        geometry,
        imageUrls,
        // Retained revisions remain readable, but the selected Designer must never
        // present a publication without prices or variants as a usable selection.
        ready:
          !contextual ||
          (!!editable &&
            typeof title === 'string' &&
            !!title.trim() &&
            title.length <= 256 &&
            catalog.variants.length > 0),
      };
    },
    async session(request: Request) {
      const grant = await input.guest.issue(new Request(request.url, { method: 'GET' }));
      if (!grant) return notFound();
      // The grant's scope is derived from the token it just minted; no second verification.
      const scope = grant.scope;
      if (!scope || scope.kind !== 'guest' || !scope.ownerHash) return notFound();
      const session = await store.issueSession({
        scope: scope as BuyerScope,
        sessionId: randomUUID(),
        expiresAt: new Date(grant.expiresAt),
        now: clock(),
        visitorKey: input.visitorKey?.(request) ?? null,
      });
      return { capability: grant.token, sessionId: session.sessionId, expiresAt: session.expiresAt.toISOString() };
    },
    async restoreDesign(scope: BuyerScope, id: string) {
      const saved = await store.getDesign(scope, id, clock());
      if (!saved) return notFound();
      const group = BuyerDraftGroupSchema.parse(saved.value);
      const original = await revisions.getValidatedPublishedRevision(scope.shopId, group.configRevisionId);
      if (!original || original.contentHash !== group.revisionContentHash) return notFound();
      const originalConfig = PublishedConfigSchema.parse(original.publishedValue);
      if (originalConfig.productId !== group.productId) return notFound();
      const presentation = await revisions.getRevisionPresentation(scope.shopId, group.configRevisionId);
      const geometryRecord = await revisions.getRevisionGeometry(scope.shopId, group.configRevisionId);
      const current = await input.core.acceptedQuotes.getEffective(scope.shopId, group.productId);
      let compatibility: ReturnType<typeof draftCompatibility> | 'legacy' = draftCompatibility(
        scope.shopId,
        group,
        current?.config ?? null,
      );
      let retained = null;
      if (presentation?.selectedSetup && geometryRecord && input.previewImages) {
        const geometry = buyerGeometry(geometryRecord.value as GeometryV1);
        const imageUrls = await input.previewImages(scope, {
          productId: group.productId,
          revisionId: group.configRevisionId,
          geometry,
          retainUntil: saved.expiresAt,
        });
        retained = {
          revisionId: group.configRevisionId,
          contentHash: group.revisionContentHash,
          selectedSetup: publicSelectedSetup(presentation.selectedSetup, geometry, imageUrls),
          geometry,
          imageUrls,
        };
      } else if (!presentation?.selectedSetup) compatibility = 'legacy';
      // Recheck the exact owned retained design after asynchronous image reads.
      const currentSaved = await store.getDesign(scope, id, clock());
      if (!currentSaved || currentSaved.version !== saved.version || +currentSaved.expiresAt !== +saved.expiresAt)
        return notFound();
      return {
        id: saved.id,
        version: saved.version,
        value: group,
        expiresAt: saved.expiresAt.toISOString(),
        compatibility,
        retained,
      };
    },
    async design(scope: BuyerScope, id: string, body: { expectedVersion: number; group: BuyerDraftGroup }) {
      const revision = await input.core.acceptedQuotes.getEffective(scope.shopId, body.group.productId);
      if (
        !revision ||
        revision.config.revisionId !== body.group.configRevisionId ||
        revision.config.revisionContentHash !== body.group.revisionContentHash
      )
        return review();
      // A draft may have no sizes or colours yet (#366); quotes still require them.
      try {
        validateCustomizationDraft(
          { ...body.group, shopId: scope.shopId, version: 'm2-customization-group-v1' },
          revision.config,
        );
      } catch {
        // A choice this publication does not offer: the buyer reviews it, nothing failed here.
        return review();
      }
      await validatePositions(scope, [body.group]);
      const expiresAt = await privateUntil(scope, [body.group]);
      return store.saveDesign(scope, {
        id,
        expectedVersion: body.expectedVersion,
        value: body.group,
        expiresAt,
        now: clock(),
      });
    },
    async propose(scope: BuyerScope, body: BuyerProposal) {
      // Before any price is read, so that no later answer can tell a right guess from a wrong one.
      if (body.company) await store.assertCompanyRefusalsLeft(scope, clock());
      const id = randomUUID(),
        ports = checkedPorts(scope, body.groups, body.country),
        request = requestFor(scope, body, id);
      // Buyer activity keeps release evidence warm for a later acceptance, off this request's path.
      try {
        input.releaseRefresh?.(scope, new Date(+clock() + RELEASE_ACTIVITY_MS));
      } catch {
        /* A refresh hint cannot change the proposal. */
      }
      // A proposal is display-only: no release or Function verification (owner decision 10 Nov 2026).
      // Acceptance verifies both before signing.
      // Request-shape and capacity bounds reject before any provider read, including stock.
      quoteRequestDigest(request, ports);
      await proposalStage('positions', () => validatePositions(scope, body.groups));
      const [prepared, stock] = await Promise.allSettled([
        proposalStage('prepare', () => proposeQuote(request, ports)),
        proposalStage('availability', () => assertAvailable(scope, body.groups, body.country)),
      ]);
      const { company } = body;
      // An unsupported country or currency keeps its own explanation (5.1.2): a stock read in that country (#962)
      // may also deny, and acceptance checks the context before stock too. For a company it would tell about its prices.
      if (
        !company &&
        prepared.status === 'rejected' &&
        prepared.reason instanceof BuyerRejectedError &&
        prepared.reason.code === 'UNSUPPORTED_MARKET'
      )
        throw prepared.reason;
      // Stock denial (sold out, deleted variant) takes precedence, as in acceptance.
      if (stock.status === 'rejected') throw stock.reason;
      // The location is a claim, so a refusal says neither the price nor the reason. A right guess is confirmed, which
      // is why a session gets few refusals.
      if (
        company &&
        (prepared.status === 'rejected'
          ? prepared.reason instanceof BuyerRejectedError &&
            ['REVIEW_REQUIRED', 'UNSUPPORTED_MARKET'].includes(prepared.reason.code)
          : prepared.value.quote.economics.groups.some((group) =>
              group.variants.some(
                ({ variantId, contextualBaseMinor }) =>
                  !wasShown(company.prices[variantId], contextualBaseMinor, prepared.value.quote.presentmentExponent),
              ),
            ))
      ) {
        await proposalStage('persistence', () => store.refuseCompanyProposal(scope, { id, now: clock() }));
        return review();
      }
      if (prepared.status === 'rejected') throw prepared.reason;
      const candidate = prepared.value,
        hash = materialHash(candidate.quote);
      const retainPrivateUntil = await proposalStage('private-retention', () => privateUntil(scope, body.groups));
      const expiresAt = new Date(Math.min(+clock() + PROPOSAL_TTL_MS, +retainPrivateUntil));
      await proposalStage('persistence', () =>
        store.putProposal(scope, {
          id,
          requestDigest: candidate.requestDigest,
          materialHash: hash,
          request,
          candidate: candidate.quote,
          company: !!company,
          expiresAt,
          retainPrivateUntil,
          now: clock(),
        }),
      );
      const quote = candidate.quote;
      const previous = await proposalStage('owned-history', () =>
        store.getLatestOwnedQuote(scope, binding(scope, ports), clock()),
      );
      return proposalStage('response-projection', () => {
        const changedGroups = previous
          ? quote.economics.groups
              .filter((group) => {
                const old = previous.quote.economics.groups.find(
                  (v) => v.canonicalIdentitySha256 === group.canonicalIdentitySha256,
                );
                return (
                  old &&
                  (old.totalMinor !== group.totalMinor ||
                    old.setupMinor !== group.setupMinor ||
                    old.customizationUnitMinor !== group.customizationUnitMinor)
                );
              })
              .map((v) => v.canonicalIdentitySha256)
          : [];
        return {
          proposalId: id,
          hash,
          expiresAt: expiresAt.toISOString(),
          currency: quote.presentmentCurrency,
          exponent: quote.presentmentExponent,
          customizedQuantity: quote.economics.customizedQuantity,
          totalMinor: quote.economics.totalMinor,
          groups: quote.economics.groups.map(
            ({
              productId,
              canonicalIdentitySha256,
              quantity,
              setupMinor,
              customizationUnitMinor,
              baseTotalMinor,
              totalMinor,
            }) => {
              const original = request.groups.find(
                ({ group }) => inputIdentityHash(canonicalDesignIdentity(group)) === canonicalIdentitySha256,
              )?.group;
              const physical = quote.physicalGroups.find(
                (group) => group.canonicalIdentitySha256 === canonicalIdentitySha256,
              );
              if (!original || !physical) throw new Error('Quote group identity unavailable');
              const { shopId: _shop, version: _version, ...selection } = original;
              return {
                productId,
                canonicalIdentitySha256,
                selection: { ...selection, variants: physical.variants.map((variant) => ({ ...variant })) },
                quantity,
                setupMinor,
                customizationUnitMinor,
                baseTotalMinor,
                totalMinor,
              };
            },
          ),
          changedGroups,
        };
      });
    },
    async accept(scope: BuyerScope, id: string, body: { hash: string; idempotencyKey: string }) {
      const key = `m7:${id}:${body.idempotencyKey}`;
      const command = {
        kind: 'accept' as const,
        key,
        requestDigest: sha256CanonicalJson({ proposalId: id, hash: body.hash, key }),
      };
      if (await store.commandDeclined(scope, { ...command, now: clock() })) throw new BuyerAcceptanceDeclinedError();
      const proposal = await store.getProposal(scope, id, clock(), true);
      if (!proposal || proposal.materialHash !== body.hash) return review();
      const request = { ...(proposal.request as QuoteRequest), idempotencyKey: key },
        ports = checkedPorts(scope, desired(request), request.country);
      await store.reserveCommand(scope, { ...command, now: clock() });
      const unchanged = (quote: Parameters<QuoteAuthorityPorts['authorization']['issue']>[0]['quote']) => {
        if (+clock() >= +proposal.expiresAt || materialHash(quote) !== proposal.materialHash)
          throw new BuyerPrecommitReviewError();
      };
      const guarded: QuoteAuthorityPorts = {
        ...ports,
        readiness: {
          ...ports.readiness,
          // The proposal hash binds the fresh pass; a changed price or context stops before readiness IO.
          observe: async (target) => {
            unchanged(target.quote);
            const observe = ports.readiness.observe;
            if (!observe) throw new Error('Buyer acceptance readiness unavailable');
            return observe(target);
          },
        },
        store: {
          ...ports.store,
          accept: (target, commit) =>
            ports.store.accept(
              {
                ...target,
                buyerCommand: {
                  ownerHash: scope.ownerHash,
                  requestDigest: command.requestDigest,
                  now: clock(),
                },
              },
              commit,
            ),
        },
        authorization: {
          ...ports.authorization,
          async issue(value) {
            unchanged(value.quote);
            return ports.authorization.issue(value);
          },
        },
      };
      const result = await acceptQuote(request, guarded).catch(async (error: unknown) => {
        if (error instanceof BuyerPrecommitReviewError) {
          const resolve = ports.store.resolveBuyerAcceptance;
          if (!resolve) throw error;
          const tenant = await ports.tenant.getActive(scope.shopId, scope.installationGeneration);
          if (!tenant) throw error;
          const resolution = await resolve({
            shopId: scope.shopId,
            installationGeneration: scope.installationGeneration,
            authorizationGeneration: tenant.authorizationGeneration,
            authorizationEpoch: tenant.authorizationEpoch,
            idempotencyKey: request.idempotencyKey,
            requestDigest: quoteRequestDigest(request, ports),
            buyerCommand: { ownerHash: scope.ownerHash, requestDigest: command.requestDigest, now: clock() },
          });
          if (resolution.outcome === 'accepted') return resolution.result;
          throw new BuyerAcceptanceDeclinedError();
        }
        throw error;
      });
      // Material hash binds replay as well as new signing; a different original acceptance cannot be linked.
      if (materialHash(result.quote) !== proposal.materialHash) return review();
      const assertIssuanceOpen = issuanceGuard(result);
      assertIssuanceOpen?.();
      await store.linkQuote(scope, {
        quoteId: result.quote.quoteId,
        proposalId: id,
        ownerBinding: binding(scope, ports),
        requestDigest: quoteRequestDigest(request, ports),
        now: clock(),
        ...(assertIssuanceOpen && { assertIssuanceOpen }),
      });
      return accepted(scope, result, request, command, assertIssuanceOpen);
    },
    /**
     * Renewal re-prices the stored accepted request (the reviewed offer), not the client's groups: a cart
     * whose quantities changed natively still renews, and the storefront applies the new line carriers to
     * the cart's current quantities. Only country, Market, capacity and the idempotency key come from the client.
     */
    async renew(scope: BuyerScope, id: string, body: BuyerDesired & { idempotencyKey: string }) {
      const owned = await store.getOwnedRequest(scope, { quoteId: id, ownerBinding: binding(scope), now: clock() });
      if (!owned) return review();
      const parsed = BuyerDesiredGroupsSchema.safeParse(desired(owned.request as QuoteRequest));
      if (!parsed.success) return review();
      const groups = parsed.data;
      const ports = checkedPorts(scope, groups, body.country),
        request = requestFor(
          scope,
          { country: body.country, marketId: body.marketId, capacity: body.capacity, groups },
          body.idempotencyKey,
        );
      const command = {
        kind: 'renew' as const,
        key: body.idempotencyKey,
        requestDigest: sha256CanonicalJson({ quoteId: id, request }),
      };
      await store.reserveCommand(scope, { ...command, now: clock() });
      const observe = ports.readiness.observe;
      if (!observe) throw new Error('Buyer renewal readiness unavailable');
      const result = await renewQuote(
        { quoteId: id, desired: request },
        {
          ...ports,
          readiness: {
            ...ports.readiness,
            // The stored request may predate the current geometry: positions are re-validated before the fence.
            observe: async (target) => {
              await proposalStage('positions', () => validatePositions(scope, groups));
              return observe(target);
            },
          },
          renewalStore: ports.renewalStore ?? input.core.renewalQuotes,
        },
      );
      return accepted(scope, result, request, command);
    },
    async confirm(scope: BuyerScope, id: string, body: { fingerprint: string; vector: Bucket[] }) {
      if (!(await store.getApplication(scope, id, clock()))) return notFound();
      return store.confirmApplication(scope, { id, observedFingerprint: vectorHash(body.vector), now: clock() });
    },
    async cartState(scope: BuyerScope, lines: ObservedLine[]) {
      if (!lines.length) return { groups: [], repairRequired: false };
      // The Functions bound customized units summed over every line, split parts included: over it, checkout refuses.
      if (lines.reduce((sum, line) => sum + line.quantity, 0) > BUYER_CART_CAPACITY.quantity) return review();
      const observed = observedGroups(),
        sets = new Set<string>(),
        quoteIds = new Set<string>();
      let expired = false;
      for (const line of lines) {
        if (line.sellingPlan) return review();
        // Historical v2 leftovers (or any other carrier) cannot be priced by the Functions: Designer repair.
        const signed = signedLine(line);
        if (!signed) return review();
        const { header, quoteId: id, setId } = signed;
        sets.add(setId);
        quoteIds.add(id);
        // One acceptance per cart: the Functions verify a single signed set.
        if (sets.size > 1) return review();
        const owned = await ownedSet(scope, signed);
        // Not this session's set (an earlier or expired one, or none stored). Still a review: ownership is not
        // relaxed and nothing about the set is disclosed beyond its own signed header. The buyer can keep the
        // lines while checkout can still accept them, else only remove them (#340, #371).
        if (!owned)
          throw new BuyerRejectedError(
            'REVIEW_REQUIRED',
            'cart set not owned by this session',
            (await checkoutRejects(scope, header)) ? 'NOT_OWNED_EXPIRED' : 'NOT_OWNED',
          );
        if (localDay(clock(), owned.quote.shopTimezone).ordinal > header.validThroughDay) expired = true;
        const design = await lineDesign(scope, owned, signed, line);
        if (!design) return review();
        observed.add(design, line);
      }
      const result = BuyerDesiredGroupsSchema.parse(observed.groups);
      // A subset of the set or changed quantities is valid under v3: only expiry needs a buyer action here.
      return {
        groups: result,
        ...(await productTitles(scope, result)),
        quoteId: [...quoteIds][0],
        repairRequired: expired,
        // Only the validity window lapsed; renewal still compares every value itself, also when the buyer is in another
        // country by then.
        renewable: expired,
      };
    },
    /**
     * The same question per line (#1301), so that one bad line doesn't hide the good ones. Only a line that checkout
     * certainly refuses and this session can't renew is `gone`, and one of a product whose customization was taken off
     * (#1387); whatever isn't certain is `named`. The country and currency never count: the shopper can switch back.
     */
    async cartItems(scope: BuyerScope, lines: ObservedLine[]) {
      const signed = lines.map(signedLine);
      // By signed header and signature, which the lines of one set share.
      const sets = new Map<string, OwnedSet | null>();
      for (const value of signed)
        if (value && !sets.has(value.prefix)) sets.set(value.prefix, await ownedSet(scope, value));
      const refusals = new Map<string, Promise<boolean>>();
      const refused = (value: SignedLine) => {
        const known = refusals.get(value.prefix) ?? checkoutRejects(scope, value.header);
        refusals.set(value.prefix, known);
        return known;
      };
      // A cart holds one signed set. Two of this session's are an interrupted update: the newest one counts, or the
      // quantities of an item would add up.
      const newest = [...sets.values()]
        .flatMap((owned) => owned ?? [])
        .sort(
          (a, b) =>
            b.authorization.validThroughDay - a.authorization.validThroughDay ||
            Date.parse(b.quote.acceptedAt) - Date.parse(a.quote.acceptedAt),
        )[0];
      const observed = observedGroups();
      const indexes: (number | undefined)[] = [];
      for (const [position, line] of lines.entries()) {
        const value = signed[position];
        const own = !!newest && value?.setId === newest.authorization.setId;
        const design = own && !line.sellingPlan ? await lineDesign(scope, newest, value, line) : null;
        indexes.push(design ? observed.add(design, line) : undefined);
      }
      if (buyerCartCapacityExceeded(observed.groups)) throw new BuyerRejectedError('CAPACITY_EXCEEDED');
      const groups = observed.groups.length ? BuyerDesiredGroupsSchema.parse(observed.groups) : [];
      const verdicts: ('sign' | 'artwork' | 'unsure')[] = [];
      for (const group of groups)
        verdicts.push(newest ? await signable(scope, group, newest.quote.shopTimezone) : 'unsure');
      const verdictOf = (position: number) => {
        const group = indexes[position];
        return group === undefined ? undefined : verdicts[group];
      };
      // Per line, never per set: one set can hold other products. The product comes from the set that signed exactly
      // this line, also another session's; without that nothing is certain.
      const signedSets = new Map<string, Awaited<ReturnType<typeof store.getSignedLines>>>();
      const products: (string | undefined)[] = [];
      // One read after the other: a cart of many sets must not take every database connection.
      for (const [position, line] of lines.entries()) {
        const value = signed[position];
        if (!value || verdictOf(position) === 'sign' || value.record.variantId !== line.variantId) continue;
        const { quoteId, setId } = value;
        const known = signedSets.get(value.prefix) ?? (await store.getSignedLines(scope, { quoteId, setId }));
        signedSets.set(value.prefix, known);
        const own = known[value.record.index];
        if (own && own.carrier === line.properties[LINE_ATTRIBUTE]) products[position] = own.productId;
      }
      const off = await input.core.configs.certainlyOff(scope.shopId, [
        ...new Set(products.flatMap((product) => product ?? [])),
      ]);
      const stateOf = async (line: ObservedLine, value: SignedLine | null, position: number) => {
        // Checkout refuses a line of the previous protocol. Another unreadable one may be newer than this server.
        if (!value) return Object.hasOwn(line.properties, LEGACY_MEMBER_ATTRIBUTE) ? 'gone' : 'named';
        const verdict = verdictOf(position);
        if (verdict === 'sign') return 'keep';
        if (off.includes(products[position] ?? '')) return 'gone';
        // An own line that isn't as signed, an own older set and a product that may only be offline for a moment could
        // still be renewed. Artwork that ends before new prices would, and another session's set, can't be.
        const lost = verdict === 'artwork' || (verdict === undefined && !sets.get(value.prefix));
        return lost && (await refused(value)) ? 'gone' : 'named';
      };
      const items: { key: string; state: (typeof BUYER_CART_ITEM_STATES)[number]; group?: number }[] = [];
      for (const [position, line] of lines.entries()) {
        const group = indexes[position];
        const state = await stateOf(line, signed[position] ?? null, position);
        items.push({ key: line.key, state, ...(group === undefined ? {} : { group }) });
      }
      const lapsed =
        !!newest &&
        localDay(clock(), newest.quote.shopTimezone).ordinal > newest.authorization.validThroughDay &&
        items.length > 0 &&
        items.every(({ state }) => state === 'keep');
      return {
        items,
        groups,
        ...(await productTitles(scope, groups)),
        ...(newest ? { quoteId: newest.quote.quoteId } : {}),
        // Renewal prices the whole accepted request again, also the designs that have left the cart.
        renewable:
          lapsed && (await artworkLasts(scope, desired(newest.request as QuoteRequest), newest.quote.shopTimezone)),
      };
    },
  };
}
function inputIdentityHash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
export type BuyerServices = ReturnType<typeof createBuyerServices>;
