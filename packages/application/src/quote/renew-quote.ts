import { createHash } from 'node:crypto';
import {
  type AcceptedQuote,
  type AcceptedQuoteResult,
  assertCurrentAtSigning,
  companyContext,
  localDay,
  normalizeMarketId,
  observeReadiness,
  proposeQuote,
  type QuoteAuthorityPorts,
  type QuoteContext,
  type QuoteIssuanceWindow,
  type QuoteRequest,
} from './accept-quote.js';
import { BuyerRejectedError, ShopDayChangedError } from './buyer-errors.js';
import { materialHash, materialHashIn } from './material.js';

export type RenewedQuoteResult = AcceptedQuoteResult & { issuance: QuoteIssuanceWindow };
export type QuoteRenewalIdentity = {
  shopId: string;
  installationGeneration: string;
  authorizationGeneration: string;
  authorizationEpoch: number;
  quoteId: string;
  ownerBinding: string;
};
export type QuoteRenewalCommand = QuoteRenewalIdentity & {
  idempotencyKey: string;
  requestDigest: string;
  materialHash: string;
  /** The buyer's current country and Market, which the new set is signed for. */
  context: QuoteContext;
  effectiveRevisions: AcceptedQuote['effectiveRevisions'];
};
export interface QuoteRenewalStore {
  getOwned(input: QuoteRenewalIdentity): Promise<AcceptedQuote | null>;
  findCompleted(input: QuoteRenewalCommand): Promise<RenewedQuoteResult | null>;
  renew(input: QuoteRenewalCommand, commit: () => Promise<RenewedQuoteResult>): Promise<RenewedQuoteResult>;
}
export type QuoteRenewalPorts = QuoteAuthorityPorts & { renewalStore: QuoteRenewalStore };

function canonical(value: unknown, depth = 0, budget = { nodes: 0, bytes: 0 }): string {
  if (depth > 16 || ++budget.nodes > 4096) throw new Error('invalid renewal request');
  budget.bytes += 2;
  if (budget.bytes > 128000) throw new Error('invalid renewal request');
  if (Array.isArray(value)) {
    if (value.length > 4096) throw new Error('invalid renewal request');
    return `[${value.map((entry) => canonical(entry, depth + 1, budget)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    if (entries.length > 64) throw new Error('invalid renewal request');
    return `{${entries
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => {
        if (key.length > 128000) throw new Error('invalid renewal request');
        const encodedKey = JSON.stringify(key);
        budget.bytes += Buffer.byteLength(encodedKey) + 2;
        return `${encodedKey}:${canonical(entry, depth + 1, budget)}`;
      })
      .join(',')}}`;
  }
  if ((typeof value === 'string' && value.length > 128000) || (typeof value === 'number' && !Number.isFinite(value)))
    throw new Error('invalid renewal request');
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('invalid renewal request');
  budget.bytes += Buffer.byteLength(encoded);
  if (budget.bytes > 128000) throw new Error('invalid renewal request');
  return encoded;
}

/** Renewal extends only an independently qualified issuance window; accepted history stays immutable.
 * Like acceptance, its one provider pass (re-pricing and readiness observation) runs before the shop
 * fence; inside it the store re-checks stored facts (installation, authorization epoch, ownership,
 * effective publication, idempotency), stored artwork usability is re-read and readiness re-checks the
 * signing key and observation freshness at the signing instant, then signs (#386, #390).
 * The accepted quote keeps the country and Market it was accepted in; the new set is signed for the buyer's
 * current ones, and only when every price and other material fact there is the same. A company's set stays with the
 * company location it was accepted for. */
export async function renewQuote(
  request: { quoteId: string; desired: QuoteRequest },
  ports: QuoteRenewalPorts,
): Promise<RenewedQuoteResult> {
  let { desired } = request;
  if (!/^[a-f0-9-]{36}$/i.test(request.quoteId) || !desired?.idempotencyKey || desired.idempotencyKey.length > 128)
    throw new Error('invalid renewal request');
  const encoded = canonical(request);
  if (Buffer.byteLength(encoded) > 128000) throw new Error('invalid renewal request');
  const ownerBinding = ports.artwork.replayBinding?.(desired);
  if (!ownerBinding || !/^[a-f0-9]{64}$/.test(ownerBinding)) throw new Error('quote resource authority unavailable');
  const tenant = await ports.tenant.getActive(desired.shopId, desired.installationGeneration);
  if (!tenant || tenant.shopId !== desired.shopId || tenant.installationGeneration !== desired.installationGeneration)
    throw new Error('inactive tenant or installation');
  const identity: QuoteRenewalIdentity = {
    shopId: desired.shopId,
    installationGeneration: desired.installationGeneration,
    authorizationGeneration: tenant.authorizationGeneration,
    authorizationEpoch: tenant.authorizationEpoch,
    quoteId: request.quoteId,
    ownerBinding,
  };
  const original = await ports.renewalStore.getOwned(identity);
  if (
    !original ||
    original.quoteId !== identity.quoteId ||
    original.shopId !== identity.shopId ||
    original.installationGeneration !== identity.installationGeneration ||
    original.authorizationGeneration !== identity.authorizationGeneration ||
    original.authorizationEpoch !== identity.authorizationEpoch
  )
    throw new Error('quote ownership unavailable');
  desired = { ...desired, ...companyContext(original) };
  const command: QuoteRenewalCommand = {
    ...identity,
    idempotencyKey: desired.idempotencyKey,
    requestDigest: createHash('sha256')
      .update('m7-renewal-v1\0')
      .update(encoded)
      .update('\0')
      .update(ownerBinding)
      .digest('hex'),
    materialHash: materialHash(original),
    context: { country: desired.country, marketId: normalizeMarketId(desired.marketId), ...companyContext(original) },
    effectiveRevisions: original.effectiveRevisions,
  };
  const completed = await ports.renewalStore.findCompleted(command);
  if (completed) return completed;
  const { quote: prepared } = await proposeQuote(desired, ports);
  // The buyer may have moved to another country or Market: the same offer there needs no new review.
  if (materialHashIn(prepared, original) !== command.materialHash) throw new BuyerRejectedError('REVIEW_REQUIRED');
  const readiness = await observeReadiness(prepared, ports);
  const issuance: QuoteIssuanceWindow = {
    issuedAt: prepared.acceptedAt,
    issuedDay: prepared.acceptedDay,
    validThroughDay: prepared.validThroughDay,
    shopTimezone: prepared.shopTimezone,
  };
  return ports.renewalStore.renew({ ...command, effectiveRevisions: prepared.effectiveRevisions }, async () => {
    if (ports.artwork.replayBinding?.(desired) !== ownerBinding) throw new Error('quote resource authority changed');
    if (localDay(ports.clock(), issuance.shopTimezone).ordinal !== issuance.issuedDay) throw new ShopDayChangedError();
    await assertCurrentAtSigning(desired, prepared, readiness, ports);
    if (localDay(ports.clock(), issuance.shopTimezone).ordinal !== issuance.issuedDay) throw new ShopDayChangedError();
    const authorization = await ports.authorization.issue({
      quote: original,
      window: issuance,
      context: command.context,
    });
    if (localDay(ports.clock(), issuance.shopTimezone).ordinal !== issuance.issuedDay) throw new ShopDayChangedError();
    if (
      !authorization.setId ||
      !authorization.envelopeCarrier ||
      authorization.validThroughDay !== issuance.validThroughDay ||
      authorization.firstValidDay > issuance.issuedDay ||
      authorization.lastValidDay < issuance.validThroughDay ||
      authorization.members.length !== original.economics.lines.length ||
      authorization.members.some((member, index) => member.lineIndex !== index || !member.carrier)
    )
      throw new Error('incomplete or invalid renewed authorization');
    return { quote: original, authorization, issuance };
  });
}
