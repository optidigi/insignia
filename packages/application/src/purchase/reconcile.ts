import { createHash, createPublicKey, verify } from 'node:crypto';
import {
  checkCompleteSet,
  decodeEnvelope,
  decodeLineCarrierV3,
  decodeMemberCarrier,
  decodePrefixV3,
  LINE_ATTRIBUTE,
  lineRefV3,
  MAX_LINES_V3,
  PREFIX_V3_CHARS,
  REF_ATTRIBUTE,
  signedForV3,
  verifyLineSetV3,
  wholeQuoteSignBytes,
} from '@insignia/cart-authorization';
import { localDay } from '../quote/accept-quote.js';
import { isAcceptedShopifyApiVersion } from '../shopify/api-version.js';
import type {
  HistoricalPurchaseOffer,
  PurchaseBinding,
  PurchaseBindingEvidence,
  PurchasePorts,
  VerifiedOrder,
} from './model.js';

// Whole-quote v2 verification is permanent for historical orders; new orders carry cart-line v3.
const envelopeKey = '_insignia_quote_v2';
const memberKey = '_insignia_member_v2';
/** Plain engineering bound shared with the Functions; quantity itself is not signed in v3. */
const MAX_CUSTOMIZED_UNITS = 10000;
function uuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function numericId(value: string | null, resource: string): string | null {
  if (!value) return null;
  if (/^[1-9][0-9]*$/.test(value)) return value;
  const prefix = `gid://shopify/${resource}/`;
  return value.startsWith(prefix) && /^[1-9][0-9]*$/.test(value.slice(prefix.length))
    ? value.slice(prefix.length)
    : null;
}
function fail(reason: string): never {
  throw new Error(reason);
}
function validTime(value: string): number {
  const result = Date.parse(value);
  if (!Number.isFinite(result)) fail('INVALID_PROVIDER_TIME');
  return result;
}
function amount(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || value.length > 20) fail('INVALID_PROVIDER_MONEY');
  return BigInt(value);
}
/**
 * How long before the order's `createdAt` a payment may be stamped. Shopify processes a checkout's
 * payment (authorization/sale) before it creates the order, so `processedAt` is normally a few
 * seconds earlier; redirect and 3-D Secure gateways can take minutes. An hour bounds that while still
 * rejecting stale or foreign transactions. Refunds stay strict: a refund cannot precede its order.
 */
export const PAYMENT_BEFORE_ORDER_TOLERANCE_MS = 60 * 60 * 1000;
/**
 * First full chronological settlement. Later refunds preserve that fact; no usage dispatch. A payment
 * processed just before the order existed counts from the order's creation: the recorded time never
 * precedes `createdAt`.
 */
export function firstFullyPaid(order: VerifiedOrder): string | null {
  const seen = new Set<string>();
  const payments = order.transactions.filter(
    (transaction) =>
      transaction.status === 'SUCCESS' &&
      (transaction.kind === 'SALE' || transaction.kind === 'CAPTURE' || transaction.kind === 'REFUND'),
  );
  if (payments.some((transaction) => transaction.occurredAt === null)) fail('PAYMENT_TIME_UNAVAILABLE');
  let settled = 0n;
  let firstPaidAt: string | null = null;
  const target = amount(order.totalPriceMinor);
  for (const transaction of [...payments].sort(
    (a, b) => validTime(a.occurredAt!) - validTime(b.occurredAt!) || a.transactionId.localeCompare(b.transactionId),
  )) {
    if (
      firstPaidAt === null &&
      payments.some(
        (other) =>
          other !== transaction &&
          validTime(other.occurredAt!) === validTime(transaction.occurredAt!) &&
          (other.kind === 'REFUND') !== (transaction.kind === 'REFUND'),
      )
    )
      fail('PAYMENT_SEQUENCE_AMBIGUOUS');
    if (!transaction.transactionId || seen.has(transaction.transactionId) || transaction.currency !== order.currency)
      fail('INVALID_PAYMENT_FACT');
    seen.add(transaction.transactionId);
    const created = validTime(order.createdAt);
    const occurred = validTime(transaction.occurredAt!);
    if (
      occurred < created - (transaction.kind === 'REFUND' ? 0 : PAYMENT_BEFORE_ORDER_TOLERANCE_MS) ||
      occurred > validTime(order.observedAt)
    )
      fail('INVALID_PAYMENT_TIME');
    settled += (transaction.kind === 'REFUND' ? -1n : 1n) * amount(transaction.amountMinor);
    if (settled < 0n) fail('PAYMENT_HISTORY_INCOMPLETE');
    if (firstPaidAt === null && transaction.kind !== 'REFUND' && settled >= target)
      firstPaidAt = occurred < created ? order.createdAt : transaction.occurredAt;
  }
  return firstPaidAt;
}
/**
 * Shopify's own Draft Orders app made this order from a draft: the merchant's staff approved it, or the customer paid the
 * draft's checkout link. A company's buyer can submit a draft, but only staff, or an app the merchant installed, can
 * approve or reprice it. So its day and its price are the merchant's decision; everything else about the signed set is checked as for any order.
 */
export function isStaffDraftOrder({ checkoutOrigin }: Pick<VerifiedOrder, 'checkoutOrigin'>): boolean {
  return (
    checkoutOrigin?.creatorAppId === 'gid://shopify/App/1354745' &&
    checkoutOrigin.sourceName === 'shopify_draft_order' &&
    /^[a-f0-9]{64}$/.test(checkoutOrigin.checkoutTokenDigest ?? '')
  );
}
/** Context evidence, retention metadata and the binding record; shared by v2 and v3 verification. */
async function bind(
  order: VerifiedOrder,
  offer: HistoricalPurchaseOffer,
  mapped: PurchaseBinding['lines'],
  checkout: PurchasePorts['checkout'],
): Promise<PurchaseBinding> {
  let evidence: PurchaseBindingEvidence;
  if (order.contextVerified && order.country !== null && order.marketId !== null) {
    evidence = { kind: 'provider_context', country: order.country, marketId: order.marketId };
  } else {
    // Only wholly unavailable historical context may use the separate matching proof.
    // Partial/contradictory context is never silently replaced by the signed quote.
    if (order.contextVerified || order.country !== null || order.marketId !== null || !checkout)
      fail('CONTEXT_UNVERIFIED');
    const origin = order.checkoutOrigin;
    if (
      !origin ||
      !origin.creatorAppId ||
      !/^gid:\/\/shopify\/App\/[1-9][0-9]{0,19}$/.test(origin.creatorAppId) ||
      (origin.sourceName !== 'web' && !isStaffDraftOrder(order)) ||
      !origin.checkoutTokenDigest ||
      !/^[a-f0-9]{64}$/.test(origin.checkoutTokenDigest)
    )
      fail('CHECKOUT_ORIGIN_UNVERIFIED');
    // Admission observes the reading installation's Functions now. It cannot vouch for the checkout
    // that enforced an earlier installation's cart, so such an order is recorded unbound.
    if (offer.quote.installationGeneration !== order.installationGeneration) fail('CHECKOUT_ENFORCEMENT_UNVERIFIED');
    const admission = await checkout.admit({ order });
    if (
      !admission ||
      admission.creatorAppId !== origin.creatorAppId ||
      validTime(admission.enforcementObservedAt) < validTime(order.observedAt)
    )
      fail('CHECKOUT_ENFORCEMENT_UNVERIFIED');
    evidence = {
      kind: 'signed_offer_order_match',
      creatorAppId: origin.creatorAppId,
      checkoutTokenDigest: origin.checkoutTokenDigest,
      enforcementObservedAt: admission.enforcementObservedAt,
      checkoutContext: null,
    };
  }
  const collectedAt = validTime(offer.payloadCollectedAt);
  const expiresAt = validTime(offer.payloadExpiresAt);
  if (collectedAt > validTime(order.createdAt) || expiresAt <= collectedAt)
    fail('HISTORICAL_RETENTION_METADATA_UNAVAILABLE');
  return {
    quoteId: offer.quote.quoteId,
    authorizationSetId: offer.authorization.setId,
    quote: offer.quote,
    ...(offer.context && { context: offer.context }),
    lines: mapped,
    // Erasure ends production detail, never the independently verified economic offer.
    designPayload: expiresAt <= validTime(order.observedAt) ? null : (offer.designPayload ?? null),
    payloadCollectedAt: offer.payloadCollectedAt,
    payloadExpiresAt: offer.payloadExpiresAt,
    evidence,
  };
}
type SignedContext = {
  /** v3 only. */
  flags?: number;
  quoteHex: string;
  setHex: string;
  generationHex: string;
  epoch: number;
  keyId: number;
  currency: string;
  exponent: number;
  country: string;
  marketId: string;
  validThroughDay: number;
};
/** Installation window, key revocation, stored history, offer window, order context and key fingerprint. */
function verifyHistory(
  order: VerifiedOrder,
  offer: HistoricalPurchaseOffer,
  header: SignedContext,
  protocolMismatch: boolean,
): void {
  const { quote, authorization, issuance } = offer;
  const context = offer.context ?? quote;
  const orderDay = localDay(new Date(order.createdAt), issuance.shopTimezone).ordinal;
  const installation = offer.installationWindow;
  if (
    !installation ||
    installation.generation !== quote.installationGeneration ||
    validTime(order.createdAt) < validTime(installation.startedAt) ||
    (installation.deactivatedAt !== null &&
      (validTime(installation.deactivatedAt) < validTime(installation.startedAt) ||
        validTime(order.createdAt) >= validTime(installation.deactivatedAt))) ||
    (quote.installationGeneration !== order.installationGeneration && installation.deactivatedAt === null)
  )
    fail('INSTALLATION_INACTIVE_AT_PURCHASE');
  if (offer.keyRevokedAt !== null && validTime(order.createdAt) >= validTime(offer.keyRevokedAt))
    fail('AUTHORIZATION_REVOKED_AT_PURCHASE');
  if (
    quote.shopId !== order.shopId ||
    protocolMismatch ||
    header.quoteHex !== quote.quoteId.replaceAll('-', '') ||
    header.setHex !== authorization.setId.replaceAll('-', '') ||
    header.generationHex !== quote.authorizationGeneration.replaceAll('-', '') ||
    header.epoch !== quote.authorizationEpoch ||
    header.keyId !== authorization.keyId ||
    header.currency !== quote.presentmentCurrency ||
    header.exponent !== quote.presentmentExponent ||
    !signedForV3(header, context) ||
    header.validThroughDay !== issuance.validThroughDay ||
    authorization.validThroughDay !== issuance.validThroughDay ||
    issuance.validThroughDay !== issuance.issuedDay + 2 ||
    issuance.shopTimezone !== quote.shopTimezone ||
    authorization.firstValidDay > issuance.issuedDay ||
    authorization.lastValidDay < issuance.validThroughDay ||
    orderDay < issuance.issuedDay ||
    // Staff may approve a draft after the signed days.
    (orderDay > issuance.validThroughDay && !isStaffDraftOrder(order)) ||
    validTime(order.createdAt) < validTime(issuance.issuedAt)
  )
    fail('AUTHORIZATION_HISTORY_MISMATCH');
  if (order.contextVerified && (order.country === null || order.marketId === null)) fail('CONTEXT_UNVERIFIED');
  if (order.currency !== header.currency) fail('ORDER_CONTEXT_MISMATCH');
  // A set with signed base prices also checks out in another country or Market: its currency and unit prices decide.
  if (
    order.contextVerified &&
    !header.flags &&
    (order.country !== header.country || numericId(order.marketId, 'Market') !== header.marketId)
  )
    fail('ORDER_CONTEXT_MISMATCH');
  if (
    offer.publicKey.length !== 32 ||
    createHash('sha256').update(offer.publicKey).digest('hex') !== authorization.publicKeyFingerprint
  )
    fail('HISTORICAL_KEY_MISMATCH');
}
async function verifyOffer(
  order: VerifiedOrder,
  offer: HistoricalPurchaseOffer,
  envelope: string,
  lines: readonly VerifiedOrder['lines'][number][],
  checkout: PurchasePorts['checkout'],
): Promise<PurchaseBinding> {
  const { quote, authorization } = offer;
  const { header, signature } = decodeEnvelope(envelope);
  const members = authorization.members.map((member) => decodeMemberCarrier(member.carrier));
  checkCompleteSet(header, members);
  verifyHistory(
    order,
    offer,
    header,
    authorization.envelopeCarrier !== envelope ||
      header.totalMinor !== quote.economics.totalMinor ||
      header.totalQuantity !== quote.economics.customizedQuantity,
  );
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(offer.publicKey)]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, wholeQuoteSignBytes(header, members), key, signature)) fail('INVALID_AUTHORIZATION_SIGNATURE');
  if (lines.length !== header.count || quote.economics.lines.length !== header.count)
    fail('INCOMPLETE_AUTHORIZATION_SET');
  const mapped = lines
    .map((line) => {
      const carriers = line.attributes.filter((attribute) => attribute.key === memberKey);
      if (carriers.length !== 1) fail('INVALID_ORDER_CARRIERS');
      const member = decodeMemberCarrier(carriers[0]!.value);
      const stored = authorization.members[member.index];
      const economic = quote.economics.lines[member.index];
      if (
        !stored ||
        stored.lineIndex !== member.index ||
        stored.carrier !== carriers[0]!.value ||
        !economic ||
        economic.lineIndex !== member.index ||
        numericId(line.productId, 'Product') !== numericId(economic.productId, 'Product') ||
        numericId(line.variantId, 'ProductVariant') !== member.variantId ||
        economic.variantId !== member.variantId ||
        line.quantity !== member.quantity ||
        economic.quantity !== member.quantity ||
        line.originalUnitPriceMinor !== member.unitMinor ||
        economic.unitPriceMinor !== member.unitMinor ||
        line.sellingPlanId !== null
      )
        fail('ORDER_LINE_MISMATCH');
      return {
        orderLineId: line.lineId,
        lineIndex: member.index,
        productId: economic.productId,
        variantId: member.variantId,
        quantity: member.quantity,
        unitPriceMinor: member.unitMinor,
      };
    })
    .sort((a, b) => a.lineIndex - b.lineIndex);
  if (mapped.some((line, index) => line.lineIndex !== index)) fail('INCOMPLETE_AUTHORIZATION_SET');
  return bind(order, offer, mapped, checkout);
}
/**
 * Cart-line v3: every ordered line verifies independently against one signed set. The order's
 * quantities are the truth (quantity is not signed); a subset of the accepted quote is admitted. A
 * discount may split one signed line into several order lines with the identical carrier: each is
 * checked and bound as its own purchase line, and their quantities sum to the ordered quantity.
 */
async function verifyOfferV3(
  order: VerifiedOrder,
  offer: HistoricalPurchaseOffer,
  prefix: string,
  lines: readonly VerifiedOrder['lines'][number][],
  checkout: PurchasePorts['checkout'],
): Promise<PurchaseBinding> {
  const { quote, authorization } = offer;
  const carriers = lines.map((line) => {
    const values = line.attributes.filter((attribute) => attribute.key === LINE_ATTRIBUTE);
    const value = values[0]?.value;
    if (values.length !== 1 || value === undefined) return fail('INVALID_ORDER_CARRIERS');
    return value;
  });
  let decoded: ReturnType<typeof decodeLineCarrierV3>[];
  try {
    decoded = carriers.map(decodeLineCarrierV3);
  } catch {
    return fail('INVALID_ORDER_CARRIERS');
  }
  const header = decoded[0]?.header;
  if (!header) return fail('INVALID_ORDER_CARRIERS');
  verifyHistory(
    order,
    offer,
    header,
    authorization.envelopeCarrier !== prefix ||
      authorization.members.length !== header.count ||
      quote.economics.lines.length !== header.count,
  );
  if (lines.length < 1) fail('INCOMPLETE_AUTHORIZATION_SET');
  // Split parts count as lines, as in the Functions: a checkout over 32 customized lines was never authorized.
  if (lines.length > MAX_LINES_V3) fail('ORDER_LINE_MISMATCH');
  // A repeated index is only a split part with the byte-identical carrier; anything else on it is not this line.
  const byIndex = new Map<number, string>();
  for (const [i, line] of decoded.entries()) {
    const carrier = carriers[i] as string;
    const first = byIndex.get(line.record.index);
    if (first === undefined) byIndex.set(line.record.index, carrier);
    else if (first !== carrier) fail('ORDER_LINE_MISMATCH');
  }
  let records: ReturnType<typeof verifyLineSetV3>['records'];
  try {
    records = verifyLineSetV3(carriers, offer.publicKey).records;
  } catch {
    return fail('INVALID_AUTHORIZATION_SIGNATURE');
  }
  // Staff may agree another price on a draft: the order's price is then the purchase's, one per signed line.
  const staffDraft = isStaffDraftOrder(order);
  const agreedUnits = new Map<number, string>();
  let units = 0;
  const mapped = lines
    .map((line, i) => {
      const record = records[i];
      const carrier = carriers[i];
      if (!record || carrier === undefined) return fail('ORDER_LINE_MISMATCH');
      const refs = line.attributes.filter((attribute) => attribute.key === REF_ATTRIBUTE);
      const stored = authorization.members[record.index];
      const economic = quote.economics.lines[record.index];
      units += line.quantity;
      const unitMinor = staffDraft ? (agreedUnits.get(record.index) ?? line.originalUnitPriceMinor) : record.unitMinor;
      agreedUnits.set(record.index, unitMinor);
      if (
        refs.length > 1 ||
        (refs.length === 1 && refs[0]?.value !== lineRefV3(header.setHex, record.index)) ||
        !stored ||
        stored.lineIndex !== record.index ||
        stored.carrier !== carrier ||
        !economic ||
        economic.lineIndex !== record.index ||
        numericId(line.productId, 'Product') !== numericId(economic.productId, 'Product') ||
        numericId(line.variantId, 'ProductVariant') !== record.variantId ||
        economic.variantId !== record.variantId ||
        economic.unitPriceMinor !== record.unitMinor ||
        line.originalUnitPriceMinor !== unitMinor ||
        line.sellingPlanId !== null ||
        !Number.isSafeInteger(line.quantity) ||
        line.quantity < 1 ||
        units > MAX_CUSTOMIZED_UNITS
      )
        fail('ORDER_LINE_MISMATCH');
      return {
        orderLineId: line.lineId,
        lineIndex: record.index,
        productId: economic.productId,
        variantId: record.variantId,
        quantity: line.quantity,
        unitPriceMinor: unitMinor,
      };
    })
    // Stable whatever order Shopify lists split parts in.
    .sort((a, b) => a.lineIndex - b.lineIndex || (a.orderLineId < b.orderLineId ? -1 : 1));
  return bind(order, offer, mapped, checkout);
}
/** Webhook identity selects a read; its body and browser cart claims never create purchase authority. */
export async function reconcilePurchase(
  input: { shopId: string; installationGeneration: string; orderId: string },
  ports: PurchasePorts,
): Promise<unknown> {
  const order = await ports.orders.read({
    shopId: input.shopId,
    installationGeneration: input.installationGeneration,
    orderId: input.orderId,
  });
  if (
    order.shopId !== input.shopId ||
    order.installationGeneration !== input.installationGeneration ||
    order.orderId !== input.orderId
  )
    fail('ORDER_OWNERSHIP_MISMATCH');
  if (!order.complete) fail('ORDER_READ_INCOMPLETE');
  const bindings: PurchaseBinding[] = [];
  let exception: string | null = null;
  try {
    const created = validTime(order.createdAt),
      updated = validTime(order.updatedAt),
      observed = validTime(order.observedAt);
    if (created > updated || updated > observed) fail('INVALID_ORDER_TIME');
    if (
      !isAcceptedShopifyApiVersion(order.sourceApiVersion) ||
      order.lines.length > 1000 ||
      order.transactions.length > 1000 ||
      order.refunds.length > 1000
    )
      fail('UNSUPPORTED_ORDER_BOUNDARY');
    if (order.edited) fail('UNSUPPORTED_ORDER_EDIT');
    const ids = new Set<string>();
    const grouped = new Map<string, { protocol: 2 | 3; carrier: string; lines: VerifiedOrder['lines'][number][] }>();
    for (const line of order.lines) {
      if (!line.lineId || ids.has(line.lineId)) fail('DUPLICATE_ORDER_LINE');
      ids.add(line.lineId);
      const marker = line.attributes.some((attribute) => attribute.key.startsWith('_insignia_'));
      if (!marker) continue;
      const envelopes = line.attributes.filter((attribute) => attribute.key === envelopeKey);
      const members = line.attributes.filter((attribute) => attribute.key === memberKey);
      const v3 = line.attributes.filter((attribute) => attribute.key === LINE_ATTRIBUTE);
      let carrier: string;
      let protocol: 2 | 3;
      if (v3.length) {
        if (v3.length !== 1 || envelopes.length || members.length) fail('INVALID_ORDER_CARRIERS');
        // The signed prefix (header + signature) identifies one issued set.
        carrier = String(v3[0]?.value).slice(0, PREFIX_V3_CHARS);
        protocol = 3;
      } else {
        if (envelopes.length !== 1 || members.length !== 1) fail('INVALID_ORDER_CARRIERS');
        carrier = String(envelopes[0]?.value);
        protocol = 2;
      }
      const key = `${protocol}:${carrier}`;
      const group = grouped.get(key) ?? { protocol, carrier, lines: [] };
      group.lines.push(line);
      grouped.set(key, group);
    }
    if (grouped.size > 1) fail('MIXED_AUTHORIZATION_SETS');
    for (const { protocol, carrier, lines } of grouped.values()) {
      let header: { quoteHex: string; setHex: string };
      if (protocol === 3) {
        try {
          header = decodePrefixV3(carrier).header;
        } catch {
          return fail('INVALID_ORDER_CARRIERS');
        }
      } else header = decodeEnvelope(carrier).header;
      const offer = await ports.offers.get({
        shopId: input.shopId,
        installationGeneration: input.installationGeneration,
        quoteId: uuid(header.quoteHex),
        authorizationSetId: uuid(header.setHex),
      });
      if (!offer) fail('AUTHORIZATION_HISTORY_UNAVAILABLE');
      bindings.push(
        protocol === 3
          ? await verifyOfferV3(order, offer, carrier, lines, ports.checkout)
          : await verifyOffer(order, offer, carrier, lines, ports.checkout),
      );
    }
  } catch (error) {
    bindings.length = 0;
    exception = error instanceof Error ? error.message : 'PURCHASE_BINDING_FAILED';
  }
  let firstPaidAt: string | null = null;
  let paymentException: string | null = null;
  try {
    firstPaidAt = order.edited ? null : firstFullyPaid(order);
  } catch (error) {
    paymentException = error instanceof Error ? error.message : 'PAYMENT_FACT_UNVERIFIED';
  }
  return ports.store.reconcile({ order, bindings, exception, paymentException, firstPaidAt });
}
