import { createHash } from 'node:crypto';
import { parseShopifyMinor } from '@insignia/domain';
import { type AcceptedQuote, companyContext, marketContext, type QuoteContext } from './accept-quote.js';
import { canonicalJson } from './canonical-json.js';

/** Material comparison excludes refreshed observation/issuance evidence, never economic or production facts.
 * Freshness, effective publication fences, resource ownership and retention remain separate mandatory checks. */
export function quoteMaterial(quote: AcceptedQuote) {
  const { effectiveAt: _effectiveAt, groups, fx, ...economics } = quote.economics;
  return {
    version: 'm7-quote-material-v1',
    shopId: quote.shopId,
    installationGeneration: quote.installationGeneration,
    authorizationGeneration: quote.authorizationGeneration,
    authorizationEpoch: quote.authorizationEpoch,
    country: quote.country,
    marketId: quote.marketId,
    ...companyContext(quote),
    shopCurrency: quote.shopCurrency,
    shopTimezone: quote.shopTimezone,
    presentmentCurrency: quote.presentmentCurrency,
    presentmentExponent: quote.presentmentExponent,
    policyVersion: quote.policyVersion,
    recognizedPolicyId: quote.recognizedPolicyId,
    trial: quote.trial,
    qualifyingUsageDisposition: quote.qualifyingUsageDisposition,
    physicalGroups: quote.physicalGroups,
    artwork: quote.artworkChecks.map(({ choiceSha256, kind }) => ({ choiceSha256, kind })),
    revisions: quote.effectiveRevisions
      .map(({ productId, revisionId, contentHash }) => ({
        productId,
        revisionId,
        contentHash,
      }))
      .sort((a, b) => a.productId.localeCompare(b.productId)),
    catalog: quote.catalogSnapshots
      .map((snapshot) => ({
        productId: snapshot.productId,
        variantId: snapshot.variantId,
        country: snapshot.context.country,
        currency: snapshot.currencyCode,
        amountMinor: parseShopifyMinor(snapshot.amount, quote.presentmentExponent).toString(),
        productIdVerified: snapshot.productIdVerified,
      }))
      .sort((a, b) => `${a.productId}:${a.variantId}`.localeCompare(`${b.productId}:${b.variantId}`)),
    economics: {
      ...economics,
      groups: groups.map(({ variants, ...group }) => ({
        ...group,
        variants: variants.map(({ contextId: _contextId, ...variant }) => variant),
      })),
      // The converted amounts are compared, not the rate: a new rate that changes no price needs no new review.
      fx: fx
        ? {
            version: fx.version,
            fromCurrency: fx.fromCurrency,
            toCurrency: fx.toCurrency,
          }
        : null,
    },
  };
}

export function materialHash(quote: AcceptedQuote): string {
  return createHash('sha256')
    .update(canonicalJson(quoteMaterial(quote)))
    .digest('hex');
}

/** The material hash `quote` would have in another country and Market if nothing else changed: only where it was
 * priced is restated, so every price, currency and production fact still counts. */
export function materialHashIn(quote: AcceptedQuote, { country, marketId }: QuoteContext): string {
  return materialHash({
    ...quote,
    country,
    marketId,
    catalogSnapshots: quote.catalogSnapshots.map((snapshot) => ({ ...snapshot, context: { country } })),
    economics: { ...quote.economics, marketContext: marketContext({ country, marketId }) },
  });
}
