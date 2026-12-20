import { randomUUID } from 'node:crypto';
import type { AcceptedQuote } from '@insignia/application';
import { signLinesV3 } from './line-v3.js';
import type { PublishedShop } from './purchase-setup.js';

/** The quote's lines signed (cart-line v3) with the shop's active key, as one new set. */
export function signQuoteV3(shop: PublishedShop, quote: AcceptedQuote, validThroughDay = quote.validThroughDay) {
  const setId = randomUUID();
  return {
    setId,
    keyId: 7,
    publicKeyFingerprint: shop.publicKeyFingerprint,
    firstValidDay: 20000,
    lastValidDay: 21000,
    validThroughDay,
    ...signLinesV3(
      {
        keyId: 7,
        generationHex: quote.authorizationGeneration.replaceAll('-', ''),
        epoch: quote.authorizationEpoch,
        quoteHex: quote.quoteId.replaceAll('-', ''),
        setHex: setId.replaceAll('-', ''),
        currency: quote.presentmentCurrency,
        exponent: quote.presentmentExponent,
        country: quote.country,
        marketId: quote.marketId,
        validThroughDay,
      },
      quote.economics.lines.map((line) => ({
        index: line.lineIndex,
        variantId: line.variantId,
        unitMinor: line.unitPriceMinor,
      })),
      shop.keys.privateKey,
    ),
  };
}

/** A fresh acceptance command for the fixture shop: a new quote, set and idempotency key, signed with
 * the fixture's active key (cart-line v3) only when `sign` runs inside the acceptance fence. */
export function acceptance(
  fixture: PublishedShop & { quote: AcceptedQuote },
  idempotencyKey: string,
  requestDigest = 'a'.repeat(64),
) {
  const quoteId = randomUUID();
  const quote = { ...fixture.quote, quoteId };
  const input = {
    shopId: fixture.shopId,
    installationGeneration: fixture.generation,
    authorizationGeneration: fixture.authorizationGeneration,
    authorizationEpoch: fixture.authorizationEpoch,
    idempotencyKey,
    requestDigest,
    effectiveRevisions: quote.effectiveRevisions,
  };
  const sign = () => ({ quote, authorization: signQuoteV3(fixture, quote) });
  return { quoteId, input, sign };
}
