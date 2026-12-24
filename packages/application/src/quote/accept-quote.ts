import { createHash } from 'node:crypto';
import { BUYER_CART_CAPACITY } from '@insignia/contracts';
import {
  CURRENCY_RESOLUTION_VERSION,
  type CustomizationGroup,
  type ProposalEconomics,
  type PublishedConfig,
  parseShopifyMinor,
  priceLeanProposal,
  ROUNDING_POLICY_VERSION,
} from '@insignia/domain';
import {
  type CatalogContextPort,
  type CatalogCountryContext,
  type CatalogVariantContextSnapshot,
  resolveFreshCatalogContext,
} from '../pricing/catalog-context.js';
import { surchargeConversion } from '../pricing/surcharge-conversion.js';
import { assertSupportedCurrency, BuyerRejectedError, ShopDayChangedError } from './buyer-errors.js';
import { canonicalJson } from './canonical-json.js';

export type ActiveQuoteTenant = {
  shopId: string;
  installationGeneration: string;
  shopifyShopGid: string;
  authorizationGeneration: string;
  authorizationEpoch: number;
};
export type ShopQuoteContext = {
  shopId: string;
  installationGeneration: string;
  shopifyShopGid: string;
  currency: string;
  timezone: string;
};
export type QuoteArtworkChoice = { kind: 'revision' | 'deferred'; id: string };
export type QuoteArtworkStatus = QuoteArtworkChoice & {
  shopId: string;
  installationGeneration: string;
  status: 'usable' | 'unavailable';
  /** Last complete shop-local civil day before deletion/expiry, derived by the trusted artwork store. */
  lastFullyUsableLocalDay: number;
  observedAt: string;
};
export interface QuoteArtworkPort {
  /** Trusted port may bind idempotency to verified resource authority, independently of client JSON. */
  replayBinding?(input: { shopId: string; installationGeneration: string }): string;
  readUsability(input: {
    shopId: string;
    installationGeneration: string;
    shopTimezone: string;
    choices: readonly QuoteArtworkChoice[];
    /** Populated only after validating each placement against the effective published policy. */
    permittedDeferredIntentIds?: readonly string[];
  }): Promise<readonly QuoteArtworkStatus[]>;
}
export type EffectiveQuoteRevision = { config: PublishedConfig; configId: string; operationId: string };
export type QuoteEntitlement = {
  active: boolean;
  freshness: 'fresh' | 'stale' | 'missing';
  recognizedPolicyId: string | null;
  policyVersion: string;
  trial: boolean;
  /** The products a plan with a limited number includes; undefined means the plan has no limit. */
  includedProductIds?: readonly string[];
  allowsDeferredArtwork?: boolean;
  qualifyingUsageDisposition: 'REQUIRES_EVENT_TIME' | 'WAIVE_TRIAL' | 'NOT_METERED' | 'DENY';
};
export type QuoteRequest = {
  shopId: string;
  installationGeneration: string;
  idempotencyKey: string;
  country: string;
  marketId: string;
  /** The numeric Shopify B2B location of a company buyer, as claimed: checkout sells the set only there. */
  companyLocationId?: string;
  groups: readonly { group: CustomizationGroup; sellingPlanId?: string | null }[];
  capacity: { ordinaryLineCount: number; inputBytes: number };
};
export type AcceptedQuoteEconomics = Omit<ProposalEconomics, 'version' | 'groups' | 'lines'> & {
  version: 'm4-quote-economics-v1';
  groups: readonly (Omit<ProposalEconomics['groups'][number], 'canonicalIdentity'> & {
    canonicalIdentitySha256: string;
  })[];
  lines: readonly (Omit<ProposalEconomics['lines'][number], 'canonicalIdentity'> & {
    canonicalIdentitySha256: string;
  })[];
};
export type AcceptedQuote = {
  schemaVersion: 'm4-accepted-quote-v1';
  quoteId: string;
  shopId: string;
  installationGeneration: string;
  authorizationGeneration: string;
  authorizationEpoch: number;
  acceptedAt: string;
  acceptedDate: string;
  acceptedDay: number;
  validThroughDay: number;
  country: string;
  marketId: string;
  /** Present when a company bought at its own prices. */
  companyLocationId?: string;
  shopCurrency: string;
  shopTimezone: string;
  presentmentCurrency: string;
  presentmentExponent: number;
  policyVersion: string;
  recognizedPolicyId: string;
  trial: boolean;
  qualifyingUsageDisposition: 'REQUIRES_EVENT_TIME' | 'WAIVE_TRIAL' | 'NOT_METERED';
  physicalGroups: readonly {
    productId: string;
    configRevisionId: string;
    revisionContentHash: string;
    canonicalIdentitySha256: string;
    variants: readonly { variantId: string; quantity: number }[];
  }[];
  artworkChecks: readonly {
    choiceSha256: string;
    kind: QuoteArtworkChoice['kind'];
    lastFullyUsableLocalDay: number;
    observedAt: string;
  }[];
  effectiveRevisions: readonly {
    configId: string;
    operationId: string;
    productId: string;
    revisionId: string;
    contentHash: string;
  }[];
  catalogSnapshots: readonly CatalogVariantContextSnapshot[];
  economics: AcceptedQuoteEconomics;
};
export type QuoteAuthorizationSet = {
  setId: string;
  keyId: number;
  publicKeyFingerprint: string;
  /** Signer key validity, covering the fixed offer window. */
  firstValidDay: number;
  lastValidDay: number;
  validThroughDay: number;
  /** Cart-line v3: the shared signed 236-character prefix (historical v2: the cart envelope). */
  envelopeCarrier: string;
  /** Cart-line v3: one complete line carrier per economics line (historical v2: member records). */
  members: readonly { lineIndex: number; carrier: string }[];
};
/** The server-owned guard used while persisting a fresh provisional authorization. */
export type QuotePersistenceDeadline = {
  expiresAt: Date;
  assertOpen(): void;
};
export type AcceptedQuoteResult = {
  quote: AcceptedQuote;
  authorization: QuoteAuthorizationSet;
  persistenceDeadline?: QuotePersistenceDeadline;
  /** Stored cutoff of a replayed provisional authorization set. */
  provisionalIssuanceExpiresAt?: Date;
};

/** The store serializes the command, locks the active installation and effective revisions,
 * then calls commit in the same transaction. It atomically stores both returned records. */
export type BuyerAcceptanceFence = { ownerHash: string; requestDigest: string; now: Date };
export type BuyerAcceptanceResolutionInput = {
  shopId: string;
  installationGeneration: string;
  authorizationGeneration: string;
  authorizationEpoch: number;
  idempotencyKey: string;
  requestDigest: string;
  buyerCommand: BuyerAcceptanceFence;
};
export class BuyerAcceptanceDeclinedError extends BuyerRejectedError {
  readonly acceptanceOutcome = 'declined' as const;
  constructor() {
    super('REVIEW_REQUIRED');
  }
}
export interface QuoteAcceptanceStore {
  resolveBuyerAcceptance?(
    input: BuyerAcceptanceResolutionInput,
  ): Promise<{ outcome: 'declined' } | { outcome: 'accepted'; result: AcceptedQuoteResult }>;
  findCompleted(input: {
    shopId: string;
    installationGeneration: string;
    authorizationGeneration: string;
    authorizationEpoch: number;
    idempotencyKey: string;
    requestDigest: string;
  }): Promise<AcceptedQuoteResult | null>;
  accept(
    input: {
      shopId: string;
      installationGeneration: string;
      authorizationGeneration: string;
      authorizationEpoch: number;
      idempotencyKey: string;
      requestDigest: string;
      buyerCommand?: BuyerAcceptanceFence;
      effectiveRevisions: AcceptedQuote['effectiveRevisions'];
    },
    commit: () => Promise<AcceptedQuoteResult>,
  ): Promise<AcceptedQuoteResult>;
}

/** Inject the production cart-authorization package here during integration. It receives the complete
 * M2 economics, performs candidate admission, and emits exact protocol carriers. */
export type QuoteIssuanceWindow = {
  issuedAt: string;
  issuedDay: number;
  validThroughDay: number;
  shopTimezone: string;
};

/** Where the prices of a set were read. In another country or Market both Functions refuse a set without signed base
 * prices; one with them passes there only while every garment costs the same, and a company's only at its own location
 * (docs/architecture/CART-LINE-V3.md). */
export type QuoteContext = { country: string; marketId: string; companyLocationId?: string };
export const companyContext = ({ companyLocationId }: { companyLocationId?: string }) =>
  companyLocationId === undefined ? {} : { companyLocationId };
const catalogCountry = (request: QuoteRequest): CatalogCountryContext => ({
  country: request.country,
  ...companyContext(request),
});
export const marketContext = ({ country, marketId }: QuoteContext) => `${country}:${marketId}`;

export interface CartAuthorizationPort {
  admit(input: { economics: ProposalEconomics; capacity: QuoteRequest['capacity'] }): void;
  /** Signs for the quote's own country and Market, or for a renewal's `context`. */
  issue(input: {
    quote: AcceptedQuote;
    window?: QuoteIssuanceWindow;
    context?: QuoteContext;
  }): Promise<QuoteAuthorizationSet>;
}

export type QuoteReadinessObservation = { assertCurrent(): Promise<void> };

export interface QuoteAuthorityPorts {
  clock(): Date;
  ids: { quoteId(): string };
  tenant: { getActive(shopId: string, installationGeneration: string): Promise<ActiveQuoteTenant | null> };
  shop: { getContext(tenant: ActiveQuoteTenant): Promise<ShopQuoteContext> };
  entitlement: { getFresh(tenant: ActiveQuoteTenant): Promise<QuoteEntitlement> };
  publication: { getEffective(shopId: string, productId: string): Promise<EffectiveQuoteRevision | null> };
  artwork: QuoteArtworkPort;
  catalog: CatalogContextPort;
  currency: { exponent(code: string): number | null };
  /** Trusted publication/key/Function readiness for signing. Proposals are display-only and skip it. */
  readiness: {
    /** Complete check at once. */
    assertReady(input: { quote: AcceptedQuote }): Promise<void>;
    /** Acceptance and renewal: provider IO (Admin, Function ownership, release evidence, stock) before the
     * signing fence. The returned check runs inside the fence: stored facts only, with observation freshness
     * applied at the signing instant. Without it, assertReady runs inside the fence. */
    observe?(input: { quote: AcceptedQuote }): Promise<QuoteReadinessObservation>;
  };
  authorization: CartAuthorizationPort;
  store: QuoteAcceptanceStore;
}

function requireTenant(value: ActiveQuoteTenant | null, request: QuoteRequest): ActiveQuoteTenant {
  if (
    !value ||
    value.shopId !== request.shopId ||
    value.installationGeneration !== request.installationGeneration ||
    !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(value.shopifyShopGid) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.authorizationGeneration) ||
    !Number.isInteger(value.authorizationEpoch) ||
    value.authorizationEpoch < 0 ||
    value.authorizationEpoch > 0xffffffff
  )
    throw new Error('inactive tenant or installation');
  return value;
}

/** No fresh Partner observation (stale or missing): retryable, unlike a recognized denial. */
export class EntitlementObservationUnavailableError extends Error {
  constructor() {
    super('Fresh entitlement observation unavailable');
    this.name = 'EntitlementObservationUnavailableError';
  }
}

function requireEntitlement(value: QuoteEntitlement): asserts value is QuoteEntitlement & {
  recognizedPolicyId: string;
  qualifyingUsageDisposition: 'REQUIRES_EVENT_TIME' | 'WAIVE_TRIAL' | 'NOT_METERED';
} {
  if (value.freshness !== 'fresh') throw new EntitlementObservationUnavailableError();
  if (!value.active || !value.recognizedPolicyId || !value.policyVersion || value.qualifyingUsageDisposition === 'DENY')
    throw new BuyerRejectedError('ENTITLEMENT_DENIED', 'fresh recognized entitlement required');
  if (value.qualifyingUsageDisposition !== 'NOT_METERED') throw new Error('Lean recurring-only entitlement required');
}

export function normalizeMarketId(value: string): string {
  if (typeof value !== 'string' || value.length > 64) throw new Error('invalid desired Market ID');
  const numeric = value.startsWith('gid://shopify/Market/') ? value.slice('gid://shopify/Market/'.length) : value;
  if (!/^[1-9][0-9]*$/.test(numeric) || BigInt(numeric) > (1n << 64n) - 1n)
    throw new Error('invalid desired Market ID');
  return numeric;
}

// ISO 3166-1 alpha-2 snapshot: IANA tzdb iso3166.tab, whose country-code
// column cites ISO/TC 46 N1127 (2024-02-29). The source file SHA-256 is
// 837c80785080c8433fd9d4ea87e78f161ac7a40389301c5153d4f90198baeb2a.
// AC, TA and XK are not ISO codes, but Shopify Markets sell to them. Keep this finite: Shopify's
// CountryCode transport is a context input, not a reason to admit other two-letter values into a signed quote.
const COUNTRIES = new Set(
  `AC TA XK AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ
BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR
CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ
MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF
PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI
SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR
TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/),
);

/** A price is valid on the shop's day of signing and this many days after it. */
export const QUOTE_VALID_DAYS_AFTER = 2;

/** Civil day ordinal is independent of server timezone and elapsed 24-hour periods. */
export function localDay(instant: Date, timezone: string): { date: string; ordinal: number } {
  if (!Number.isFinite(instant.getTime())) throw new Error('invalid acceptance instant');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (part: string) => parts.find((value) => value.type === part)?.value;
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day))
    throw new Error('invalid shop timezone');
  return {
    date: `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`,
    ordinal: Math.floor(Date.UTC(year, month - 1, day) / 86400000),
  };
}

/** Bound hostile nested JSON before canonicalizing or reading any provider. */
function boundedRequestBytes(value: unknown): number {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let nodes = 0;
  let bytes = 0;
  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry) break;
    if (++nodes > 4096 || entry.depth > 16)
      throw new Error('candidate request complexity exceeded before provider reads');
    const item = entry.value;
    if (typeof item === 'string') {
      if (item.length > 128_000) throw new Error('candidate request bytes exceeded before provider reads');
      bytes += Buffer.byteLength(item, 'utf8') + 2;
    } else if (item === null || typeof item === 'boolean' || typeof item === 'number') {
      if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('invalid candidate request number');
      bytes += 24;
    } else if (typeof item === 'object') {
      bytes += 2;
      if (Array.isArray(item)) {
        if (item.length > 4096) throw new Error('candidate request complexity exceeded before provider reads');
        for (const child of item) stack.push({ value: child, depth: entry.depth + 1 });
        bytes += item.length;
      } else {
        let keys = 0;
        for (const key in item) {
          if (!Object.hasOwn(item, key)) continue;
          if (++keys > 64) throw new Error('candidate request complexity exceeded before provider reads');
          if (key.length > 128_000) throw new Error('candidate request bytes exceeded before provider reads');
          bytes += Buffer.byteLength(key, 'utf8') + 3;
          stack.push({ value: (item as Record<string, unknown>)[key], depth: entry.depth + 1 });
        }
      }
    } else {
      throw new Error('invalid candidate request value');
    }
    if (bytes > 128_000) throw new Error('candidate request bytes exceeded before provider reads');
  }
  return bytes;
}

function identityDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Keep the priced monetary breakdown and bucket order without retaining an artwork-linked identity. */
function acceptedEconomics(value: ProposalEconomics): AcceptedQuoteEconomics {
  return {
    ...value,
    version: 'm4-quote-economics-v1',
    groups: value.groups.map(({ canonicalIdentity, ...group }) => ({
      ...group,
      canonicalIdentitySha256: identityDigest(canonicalIdentity),
    })),
    lines: value.lines.map(({ canonicalIdentity, ...line }) => ({
      ...line,
      canonicalIdentitySha256: identityDigest(canonicalIdentity),
    })),
  };
}

function artworkChoices(groups: readonly CustomizationGroup[]): QuoteArtworkChoice[] {
  const choices = new Map<string, QuoteArtworkChoice>();
  for (const group of groups) {
    for (const placement of group.design.placements) {
      const { artwork } = placement;
      const id = artwork.kind === 'revision' ? artwork.revisionId : artwork.intentId;
      choices.set(`${artwork.kind}:${id}`, { kind: artwork.kind, id });
      if (choices.size > 256) throw new Error('artwork candidate capacity exceeded');
    }
  }
  return [...choices.values()].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
}

async function usableArtwork(
  port: QuoteArtworkPort,
  request: QuoteRequest,
  timezone: string,
  choices: readonly QuoteArtworkChoice[],
  throughDay: number,
  clock: () => Date,
): Promise<AcceptedQuote['artworkChecks']> {
  const result = await port.readUsability({
    shopId: request.shopId,
    installationGeneration: request.installationGeneration,
    shopTimezone: timezone,
    choices,
    permittedDeferredIntentIds: choices.filter((choice) => choice.kind === 'deferred').map((choice) => choice.id),
  });
  const now = clock();
  if (!Number.isFinite(now.getTime())) throw new Error('artwork observation clock unavailable');
  if (!Array.isArray(result) || result.length !== choices.length)
    throw new Error('complete artwork usability required');
  const checks: AcceptedQuote['artworkChecks'][number][] = [];
  for (const [index, choice] of choices.entries()) {
    const item = result[index];
    const observed = item && new Date(item.observedAt).getTime();
    if (
      !item ||
      item.shopId !== request.shopId ||
      item.installationGeneration !== request.installationGeneration ||
      item.kind !== choice.kind ||
      item.id !== choice.id ||
      !Number.isSafeInteger(item.lastFullyUsableLocalDay) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.observedAt) ||
      !Number.isFinite(observed) ||
      observed > now.getTime() ||
      now.getTime() - observed > 5 * 60 * 1000
    )
      throw new Error('artwork unavailable through complete quote window');
    // Expired, rejected or still-inspecting artwork: the buyer uploads it again.
    if (item.status !== 'usable' || item.lastFullyUsableLocalDay < throughDay)
      throw new BuyerRejectedError('ARTWORK_EXPIRED', 'artwork unavailable through complete quote window');
    checks.push({
      choiceSha256: identityDigest(`${choice.kind}:${choice.id}`),
      kind: choice.kind,
      lastFullyUsableLocalDay: item.lastFullyUsableLocalDay,
      observedAt: item.observedAt,
    });
  }
  return checks;
}

function validAuthorization(quote: AcceptedQuote, set: QuoteAuthorizationSet): void {
  if (
    !set.setId ||
    !Number.isSafeInteger(set.keyId) ||
    set.keyId < 1 ||
    set.keyId > 65535 ||
    !set.publicKeyFingerprint ||
    !set.envelopeCarrier ||
    set.firstValidDay > quote.acceptedDay ||
    set.lastValidDay < quote.validThroughDay ||
    set.validThroughDay !== quote.validThroughDay ||
    !Number.isInteger(set.firstValidDay) ||
    !Number.isInteger(set.lastValidDay) ||
    set.members.length !== quote.economics.lines.length ||
    set.members.some((member, index) => member.lineIndex !== index || !member.carrier)
  )
    throw new Error('incomplete or invalid cart authorization');
}

/** Over one signed set, or (`CART_LINES`) over the cart's 200 lines in total: removing items helps. */
function capacityExceeded(stage: string, reason?: 'CART_LINES'): BuyerRejectedError {
  return new BuyerRejectedError('CAPACITY_EXCEEDED', `candidate capacity exceeded ${stage}`, reason);
}

function validatedRequest(
  request: QuoteRequest,
  ports: QuoteAuthorityPorts,
): { marketId: string; requestDigest: string } {
  if (
    !request.shopId ||
    !/^[1-9][0-9]*$/.test(request.installationGeneration) ||
    !request.idempotencyKey ||
    request.idempotencyKey.length > 128 ||
    typeof request.country !== 'string' ||
    !/^[A-Z]{2}$/.test(request.country) ||
    (request.companyLocationId !== undefined && !/^[1-9][0-9]{0,18}$/.test(request.companyLocationId)) ||
    !Array.isArray(request.groups) ||
    request.groups.length === 0
  )
    throw new Error('invalid quote request');
  if (!COUNTRIES.has(request.country))
    throw new BuyerRejectedError('UNSUPPORTED_MARKET', 'unsupported country', undefined, {
      reason: 'COUNTRY_UNRECOGNISED',
    });
  if (
    !request.capacity ||
    !Number.isSafeInteger(request.capacity.ordinaryLineCount) ||
    request.capacity.ordinaryLineCount < 0 ||
    !Number.isSafeInteger(request.capacity.inputBytes) ||
    request.capacity.inputBytes < 0 ||
    request.capacity.inputBytes > 128_000
  )
    throw new Error('invalid candidate capacity before provider reads');
  // One signed set covers the whole cart: the buyer can act on these by removing items.
  if (request.groups.length > BUYER_CART_CAPACITY.variants) throw capacityExceeded('before provider reads');
  let requestedVariants = 0;
  let requestedQuantity = 0;
  for (const entry of request.groups) {
    if (
      !entry?.group ||
      typeof entry.group.productId !== 'string' ||
      !Array.isArray(entry.group.variants) ||
      entry.group.variants.length === 0
    )
      throw new Error('invalid quote group');
    requestedVariants += entry.group.variants.length;
    if (requestedVariants > BUYER_CART_CAPACITY.variants) throw capacityExceeded('before provider reads');
    for (const variant of entry.group.variants) {
      if (!variant || !Number.isSafeInteger(variant.quantity) || variant.quantity < 1)
        throw new Error('invalid quote physical quantity');
      requestedQuantity += variant.quantity;
    }
    if (requestedQuantity > BUYER_CART_CAPACITY.quantity) throw capacityExceeded('before provider reads');
  }
  if (requestedVariants + request.capacity.ordinaryLineCount > BUYER_CART_CAPACITY.cartLines)
    throw capacityExceeded('before provider reads', 'CART_LINES');
  boundedRequestBytes(request);
  const marketId = normalizeMarketId(request.marketId);
  if (request.groups.some((entry) => entry.sellingPlanId !== undefined && entry.sellingPlanId !== null))
    throw new Error('paid customization with selling plan');
  const digest = createHash('sha256').update(canonicalJson({ ...request, marketId }));
  if (ports.artwork.replayBinding) {
    const binding = ports.artwork.replayBinding(request);
    if (!/^[a-f0-9]{64}$/.test(binding)) throw new Error('quote resource authority unavailable');
    digest.update('\0m6-quote-resource-authority-v1\0').update(binding);
  }
  const requestDigest = digest.digest('hex');
  return { marketId, requestDigest };
}

/** Unsigned authoritative candidate. It is evidence for buyer review, never a reusable acceptance command. */
export type PreparedQuote = { quote: AcceptedQuote; requestDigest: string };

/** Trusted server commands use the same bounded, owner-bound digest for durable replay links. */
export function quoteRequestDigest(request: QuoteRequest, ports: QuoteAuthorityPorts): string {
  return validatedRequest(request, ports).requestDigest;
}

/** Display-only proposal candidate: authoritative pricing without signing readiness (owner decision
 * 10 Nov 2026). Release/Function verification remains mandatory at acceptance and renewal. */
export async function proposeQuote(request: QuoteRequest, ports: QuoteAuthorityPorts): Promise<PreparedQuote> {
  const { marketId, requestDigest } = validatedRequest(request, ports);
  const tenant = requireTenant(await ports.tenant.getActive(request.shopId, request.installationGeneration), request);
  const prepared = await prepareValidatedQuote(request, ports, tenant, marketId, requestDigest);
  return { quote: prepared.quote, requestDigest: prepared.requestDigest };
}

/** One fresh provider pass (including the one contextual price lookup per signing) runs before the
 * signing fence. The store's fence re-checks stored facts: installation, authorization epoch,
 * effective publication, idempotency and buyer command; stored artwork usability is re-read;
 * readiness re-checks the signing key and applies observation freshness at signing. No provider IO runs while the shop row is locked
 * (owner decision 10 Nov 2026: a provider change in the seconds between read and signing is accepted). */
export async function acceptQuote(request: QuoteRequest, ports: QuoteAuthorityPorts): Promise<AcceptedQuoteResult> {
  const { marketId, requestDigest } = validatedRequest(request, ports);
  const tenant = requireTenant(await ports.tenant.getActive(request.shopId, request.installationGeneration), request);
  const completed = await ports.store.findCompleted({
    shopId: request.shopId,
    installationGeneration: request.installationGeneration,
    authorizationGeneration: tenant.authorizationGeneration,
    authorizationEpoch: tenant.authorizationEpoch,
    idempotencyKey: request.idempotencyKey,
    requestDigest,
  });
  if (completed) return completed;
  const prepared = await prepareValidatedQuote(request, ports, tenant, marketId, requestDigest);
  const { quote } = prepared;
  const readiness = await observeReadiness(quote, ports);
  return ports.store.accept(prepared.fence, async () => {
    if (localDay(ports.clock(), quote.shopTimezone).ordinal !== quote.acceptedDay) throw new ShopDayChangedError();
    await assertCurrentAtSigning(request, quote, readiness, ports);
    if (localDay(ports.clock(), quote.shopTimezone).ordinal !== quote.acceptedDay) throw new ShopDayChangedError();
    const authorization = await ports.authorization.issue({ quote });
    validAuthorization(quote, authorization);
    return { quote, authorization };
  });
}

/** Provider readiness observed before a signing fence (acceptance and renewal). */
export async function observeReadiness(
  quote: AcceptedQuote,
  ports: QuoteAuthorityPorts,
): Promise<QuoteReadinessObservation> {
  return ports.readiness.observe
    ? ports.readiness.observe({ quote })
    : { assertCurrent: () => ports.readiness.assertReady({ quote }) };
}

/** Inside a signing fence: contextual prices observed before it must still be fresh (a pure re-check),
 * the stored artwork must still be usable through the quote window, then readiness checks stored facts
 * and applies observation freshness at the signing instant. */
export async function assertCurrentAtSigning(
  request: QuoteRequest,
  quote: AcceptedQuote,
  readiness: QuoteReadinessObservation,
  ports: Pick<QuoteAuthorityPorts, 'artwork' | 'clock'>,
): Promise<void> {
  const clock = ports.clock;
  for (const product of new Set(quote.catalogSnapshots.map((snapshot) => snapshot.productId))) {
    const snapshots = quote.catalogSnapshots.filter((snapshot) => snapshot.productId === product);
    await resolveFreshCatalogContext(
      { resolveVariantContext: async () => snapshots },
      {
        shopId: request.shopId,
        installationGeneration: request.installationGeneration,
        productId: product,
        variantIds: snapshots.map((snapshot) => snapshot.variantId),
        context: catalogCountry(request),
      },
      clock,
    );
  }
  // Stored artwork usability again at the signing instant (#390): an erasure or expiry committed after
  // the read before the fence rejects here as ARTWORK_EXPIRED, before signing. A stored read only: the
  // store answers it with one indexed query on the fence connection.
  await usableArtwork(
    ports.artwork,
    request,
    quote.shopTimezone,
    artworkChoices(request.groups.map((entry) => entry.group)),
    quote.validThroughDay,
    clock,
  );
  await readiness.assertCurrent();
}

async function freshCatalog(request: QuoteRequest, ports: QuoteAuthorityPorts, products: readonly string[]) {
  const result: CatalogVariantContextSnapshot[] = [];
  for (let offset = 0; offset < products.length; offset += 4) {
    const batch = await Promise.all(
      products.slice(offset, offset + 4).map((productId) =>
        resolveFreshCatalogContext(
          ports.catalog,
          {
            shopId: request.shopId,
            installationGeneration: request.installationGeneration,
            productId,
            variantIds: [
              ...new Set(
                request.groups
                  .filter(({ group }) => group.productId === productId)
                  .flatMap(({ group }) => group.variants.map((variant) => variant.variantId)),
              ),
            ],
            context: catalogCountry(request),
          },
          ports.clock,
        ),
      ),
    );
    result.push(...batch.flat());
  }
  return result;
}

/** Settle every started read before reporting, then report the first failure in dependency order. */
function settledValue<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

async function prepareValidatedQuote(
  request: QuoteRequest,
  ports: QuoteAuthorityPorts,
  tenant: ActiveQuoteTenant,
  marketId: string,
  requestDigest: string,
) {
  const groups = request.groups.map((entry) => entry.group);
  const products = [...new Set(groups.map((group) => group.productId))];
  const effectiveRevisions = async () => {
    const revisions = await Promise.all(
      products.map((product) => ports.publication.getEffective(request.shopId, product)),
    );
    return revisions.map((revision, index) => {
      const product = products[index];
      if (!revision)
        throw new BuyerRejectedError('PRODUCT_UNAVAILABLE', 'no effective published revision for requested product');
      if (
        revision.config.shopId !== request.shopId ||
        revision.config.productId !== product ||
        !revision.configId ||
        !revision.operationId
      )
        throw new Error('no effective published revision for requested product');
      if (
        groups.some(
          (group) =>
            group.productId === product &&
            (group.configRevisionId !== revision.config.revisionId ||
              group.revisionContentHash !== revision.config.revisionContentHash),
        )
      )
        throw new BuyerRejectedError('REVIEW_REQUIRED', 'product configuration republished');
      return revision;
    });
  };
  // Independent reads overlap: subscription, live shop context, and effective revisions followed by the
  // contextual catalog. The published, live shop and presentment currencies are compared below.
  const revisionsRead = effectiveRevisions();
  const [entitlementResult, shopResult, revisionsResult, catalogResult] = await Promise.allSettled([
    ports.entitlement.getFresh(tenant),
    ports.shop.getContext(tenant),
    revisionsRead,
    revisionsRead.then(() => freshCatalog(request, ports, products)),
  ]);
  const entitlement = settledValue(entitlementResult);
  requireEntitlement(entitlement);
  const included = entitlement.includedProductIds;
  if (included && products.some((id) => !included.includes(id)))
    throw new BuyerRejectedError('ENTITLEMENT_DENIED', 'The plan does not include this product');
  if (
    entitlement.allowsDeferredArtwork === false &&
    artworkChoices(groups).some((choice) => choice.kind === 'deferred')
  )
    throw new BuyerRejectedError('ENTITLEMENT_DENIED', 'Artwork is required before checkout on this plan');
  const shop = settledValue(shopResult);
  if (
    shop.shopId !== tenant.shopId ||
    shop.installationGeneration !== tenant.installationGeneration ||
    shop.shopifyShopGid !== tenant.shopifyShopGid ||
    !/^[A-Z]{3}$/.test(shop.currency)
  )
    throw new Error('shop context identity or currency mismatch');
  const revisions = settledValue(revisionsResult);
  const catalogSnapshots = settledValue(catalogResult);
  const presentment = catalogSnapshots[0]?.currencyCode;
  if (!presentment || catalogSnapshots.some((snapshot) => snapshot.currencyCode !== presentment))
    throw new Error('mixed presentment currency');
  if (revisions.some((revision) => revision.config.shopCurrency !== shop.currency))
    throw new Error('published shop currency mismatch');
  // The base prices are Shopify's for the request's country. Country and Market are signed as claimed: checkout refuses
  // a cart in another currency, and one in another country unless its garments cost the same signed base prices there.
  const currencies = { shopCurrency: shop.currency, presentment, marketId };
  assertSupportedCurrency(currencies);
  const fx = await surchargeConversion(
    currencies,
    // A company catalog's own markup after the conversion looks like Shopify's fee, so its prices name no rate.
    request.companyLocationId ? [] : catalogSnapshots.map((snapshot) => snapshot.conversion),
    () =>
      ports.catalog.resolveStoreConversions({
        shopId: request.shopId,
        installationGeneration: request.installationGeneration,
        context: { country: request.country },
      }),
  );
  const exponent = ports.currency.exponent(presentment);
  const shopExponent = ports.currency.exponent(shop.currency);
  if (exponent === null || shopExponent === null || ![0, 2, 3].includes(exponent) || ![0, 2, 3].includes(shopExponent))
    throw new Error('unsupported currency exponent');
  // Final per-garment surcharges on Shopify's price for this country, converted only when the currencies differ.
  const pricing = {
    shopId: request.shopId,
    groups,
    configs: revisions.map((entry) => entry.config),
    bases: catalogSnapshots.map((snapshot) => ({
      shopId: request.shopId,
      productId: snapshot.productId,
      variantId: snapshot.variantId,
      currency: presentment,
      minor: parseShopifyMinor(snapshot.amount, exponent).toString(),
      contextId: `${request.country}:${marketId}:${snapshot.observedAt}:${snapshot.correlation.requestId ?? ''}`,
    })),
    currency: {
      version: CURRENCY_RESOLUTION_VERSION as typeof CURRENCY_RESOLUTION_VERSION,
      presentmentCurrency: presentment,
      exponents: { [presentment]: exponent, [shop.currency]: shopExponent },
    },
    ...(fx && { fx }),
    effectiveAt: ports.clock().toISOString(),
    marketContext: marketContext({ country: request.country, marketId }),
    roundingPolicy: ROUNDING_POLICY_VERSION as typeof ROUNDING_POLICY_VERSION,
  };
  const economics = priceLeanProposal(pricing);
  if (
    economics.lines.length > BUYER_CART_CAPACITY.variants ||
    economics.customizedQuantity > BUYER_CART_CAPACITY.quantity
  )
    throw capacityExceeded('after pricing');
  if (economics.lines.length + request.capacity.ordinaryLineCount > BUYER_CART_CAPACITY.cartLines)
    throw capacityExceeded('after pricing', 'CART_LINES');
  ports.authorization.admit({ economics, capacity: request.capacity });
  const acceptedInstant = ports.clock();
  const day = localDay(acceptedInstant, shop.timezone);
  const choices = artworkChoices(groups);
  const artworkChecks = await usableArtwork(
    ports.artwork,
    request,
    shop.timezone,
    choices,
    day.ordinal + QUOTE_VALID_DAYS_AFTER,
    ports.clock,
  );
  const quote: AcceptedQuote = {
    schemaVersion: 'm4-accepted-quote-v1',
    quoteId: ports.ids.quoteId(),
    shopId: request.shopId,
    installationGeneration: request.installationGeneration,
    authorizationGeneration: tenant.authorizationGeneration,
    authorizationEpoch: tenant.authorizationEpoch,
    acceptedAt: acceptedInstant.toISOString(),
    acceptedDate: day.date,
    acceptedDay: day.ordinal,
    validThroughDay: day.ordinal + QUOTE_VALID_DAYS_AFTER,
    country: request.country,
    marketId,
    ...companyContext(request),
    shopCurrency: shop.currency,
    shopTimezone: shop.timezone,
    presentmentCurrency: presentment,
    presentmentExponent: exponent,
    policyVersion: entitlement.policyVersion,
    recognizedPolicyId: entitlement.recognizedPolicyId,
    trial: entitlement.trial,
    qualifyingUsageDisposition: entitlement.qualifyingUsageDisposition,
    physicalGroups: economics.groups.map((group) => ({
      productId: group.productId,
      configRevisionId: group.configRevisionId,
      revisionContentHash: group.revisionContentHash,
      canonicalIdentitySha256: identityDigest(group.canonicalIdentity),
      variants: group.variants.map((variant) => ({ variantId: variant.variantId, quantity: variant.quantity })),
    })),
    artworkChecks,
    effectiveRevisions: revisions.map(({ config, configId, operationId }) => ({
      configId,
      operationId,
      productId: config.productId,
      revisionId: config.revisionId,
      contentHash: config.revisionContentHash,
    })),
    catalogSnapshots,
    economics: acceptedEconomics(economics),
  };
  return {
    quote,
    requestDigest,
    fence: {
      shopId: request.shopId,
      installationGeneration: request.installationGeneration,
      authorizationGeneration: tenant.authorizationGeneration,
      authorizationEpoch: tenant.authorizationEpoch,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      effectiveRevisions: quote.effectiveRevisions,
    },
  };
}
