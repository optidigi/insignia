import { describe, expect, it, vi } from 'vitest';
import { config, now, quoteFixture, request } from '../../test/quote-fixture.js';
import { acceptQuote, proposeQuote } from './accept-quote.js';
import { materialHash } from './material.js';
import { type QuoteRenewalStore, renewQuote } from './renew-quote.js';

const GBP = { fromCurrency: 'USD', toCurrency: 'GBP', rateDecimal: '0.837687', feeDecimal: '1.02' };
const british = { ...request, country: 'GB' };

/** A store in USD with a $5.00 surcharge, read by a shopper whose price is £20.00. */
async function convertedFixture() {
  const fixture = quoteFixture();
  const { ports } = fixture;
  const priced = structuredClone(config);
  for (const rule of priced.pricingRules) rule.rate.amount.shopDecimal = '5.00';
  vi.mocked(ports.publication.getEffective).mockResolvedValue({ config: priced, configId: 'cfg', operationId: 'op' });
  const [snapshot] = await ports.catalog.resolveVariantContext({} as never);
  if (!snapshot) throw new Error('fixture unavailable');
  const shown = { ...snapshot, context: { country: 'GB' }, amount: '20.0', currencyCode: 'GBP', conversion: GBP };
  const prices = vi.mocked(ports.catalog.resolveVariantContext).mockResolvedValue([shown]);
  const store = vi.mocked(ports.catalog.resolveStoreConversions);
  prices.mockClear();
  return { ...fixture, priced, shown, prices, store };
}
const refusal = (reason: string) => ({
  name: 'BuyerRejectedError',
  code: 'UNSUPPORTED_MARKET',
  market: { reason, storefrontMarketId: '42' },
});

describe('a shopper who pays in another currency than the store’s', () => {
  it('pays Shopify’s price plus the surcharge at Shopify’s own rate, and the quote records how', async () => {
    const { ports, store, prices } = await convertedFixture();
    const { quote } = await acceptQuote(british, ports);
    // 5.00 × 0.837687 × 1.02 = 4.2722…
    expect(quote).toMatchObject({ shopCurrency: 'USD', presentmentCurrency: 'GBP', country: 'GB' });
    expect(quote.economics).toMatchObject({
      totalMinor: '4854',
      roundingPolicy: 'm2-half-up-v2',
      fx: { ...GBP, version: 'm2-fx-resolution-v2', source: 'PRODUCT' },
      groups: [{ unitComponents: [{ sourceDecimal: '5.00', resolvedMinor: '427', resolution: 'fx' }] }],
      lines: [{ quantity: 2, unitPriceMinor: '2427', lineTotalMinor: '4854' }],
    });
    expect(prices).toHaveBeenCalledTimes(1);
    expect(store).not.toHaveBeenCalled();
  });

  it('a surcharge of zero stays zero', async () => {
    const { ports, priced } = await convertedFixture();
    for (const rule of priced.pricingRules) rule.rate.amount.shopDecimal = '0.00';
    expect((await proposeQuote(british, ports)).quote.economics.totalMinor).toBe('4000');
  });

  it('the store’s own currency needs no rate and no extra read', async () => {
    const { ports } = quoteFixture();
    const { economics } = (await acceptQuote(request, ports)).quote;
    expect(economics).toMatchObject({ fx: null, roundingPolicy: 'm2-half-even-v1' });
    expect(ports.catalog.resolveVariantContext).toHaveBeenCalledTimes(1);
    expect(ports.catalog.resolveStoreConversions).not.toHaveBeenCalled();
  });

  it('a fixed price shows no rate, so one read of the store’s other products does', async () => {
    const { ports, prices, shown, store } = await convertedFixture();
    const { conversion: _hidden, ...fixed } = shown;
    prices.mockResolvedValue([fixed]);
    store.mockResolvedValue([GBP, GBP]);
    const { quote } = await proposeQuote(british, ports);
    expect(quote.economics).toMatchObject({ totalMinor: '4854', fx: { ...GBP, source: 'STORE' } });
    expect(store).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledWith({ shopId: 'shop', installationGeneration: '1', context: { country: 'GB' } });
  });

  it('a company’s own price names no rate: its catalog’s markup would pass for Shopify’s fee', async () => {
    const { ports, prices, shown, store } = await convertedFixture();
    const context = { country: 'GB', companyLocationId: '5210341642' };
    prices.mockResolvedValue([{ ...shown, context, conversion: { ...GBP, feeDecimal: '1.03' } }]);
    store.mockResolvedValue([GBP]);
    const { quote } = await proposeQuote({ ...british, companyLocationId: '5210341642' }, ports);
    expect(quote.economics).toMatchObject({ totalMinor: '4854', fx: { ...GBP, source: 'STORE' } });
    expect(store).toHaveBeenCalledWith({ shopId: 'shop', installationGeneration: '1', context: { country: 'GB' } });
  });

  it('without a rate for this pair the shopper is refused, never charged a guess', async () => {
    const { ports, prices, shown, store } = await convertedFixture();
    const { conversion: _hidden, ...fixed } = shown;
    prices.mockResolvedValue([fixed]);
    await expect(acceptQuote(british, ports)).rejects.toMatchObject(refusal('CURRENCY_RATE_UNAVAILABLE'));
    // A price list in a third currency shows that currency's rate, which is not the store's.
    const other = { ...GBP, fromCurrency: 'EUR' };
    prices.mockResolvedValue([{ ...shown, conversion: other }]);
    store.mockResolvedValue([other]);
    await expect(acceptQuote(british, ports)).rejects.toMatchObject(refusal('CURRENCY_RATE_UNAVAILABLE'));
    expect(ports.authorization.issue).not.toHaveBeenCalled();
  });

  it('two different rates for the pair fail as retryable, wherever they show', async () => {
    const conflict = { name: 'CatalogContextUnavailable', reason: 'rate_conflict', transient: true };
    for (const second of [
      { ...GBP, rateDecimal: '0.837688' },
      { ...GBP, feeDecimal: '1' },
    ]) {
      const { ports, prices, shown, store } = await convertedFixture();
      const { conversion: _hidden, ...fixed } = shown;
      prices.mockResolvedValue([fixed]);
      store.mockResolvedValue([GBP, second]);
      await expect(acceptQuote(british, ports)).rejects.toMatchObject(conflict);
      store.mockClear();
      prices.mockResolvedValue([
        { ...shown, conversion: GBP },
        { ...shown, variantId: 'variant-2', conversion: second },
      ]);
      const [first] = british.groups;
      if (!first) throw new Error('fixture unavailable');
      const both = structuredClone(first);
      both.group.variants = ['variant', 'variant-2'].map((variantId) => ({ variantId, quantity: 1 }));
      await expect(acceptQuote({ ...british, groups: [both] }, ports)).rejects.toMatchObject(conflict);
      expect(store).not.toHaveBeenCalled();
      expect(ports.authorization.issue).not.toHaveBeenCalled();
    }
  });

  it('a failed read of the store’s other products is a failure to retry, not a missing rate', async () => {
    const { ports, prices, shown, store } = await convertedFixture();
    const { conversion: _hidden, ...fixed } = shown;
    prices.mockResolvedValue([fixed]);
    const failure = new Error('throttled');
    store.mockRejectedValue(failure);
    await expect(acceptQuote(british, ports)).rejects.toBe(failure);
  });

  it('a new rate is a different quote exactly when it changes a price', async () => {
    const { ports, prices, shown } = await convertedFixture();
    const at = async (rateDecimal: string) => {
      prices.mockResolvedValue([{ ...shown, conversion: { ...GBP, rateDecimal } }]);
      return materialHash((await proposeQuote(british, ports)).quote);
    };
    const reviewed = await at(GBP.rateDecimal);
    expect(await at('0.8377')).toBe(reviewed);
    expect(await at('0.85')).not.toBe(reviewed);
  });

  it('renewing a signed cart keeps its price while the amounts hold, and asks for review when they do not', async () => {
    const { ports, prices, shown } = await convertedFixture();
    ports.artwork.replayBinding = () => 'b'.repeat(64);
    const original = structuredClone((await acceptQuote(british, ports)).quote);
    const renewalStore: QuoteRenewalStore = {
      getOwned: async () => original,
      findCompleted: async () => null,
      renew: async (_input, commit) => commit(),
    };
    const renew = (idempotencyKey: string) =>
      renewQuote({ quoteId: original.quoteId, desired: { ...british, idempotencyKey } }, { ...ports, renewalStore });
    ports.clock = () => new Date(+now + 60_000);
    prices.mockResolvedValue([{ ...shown, conversion: { ...GBP, rateDecimal: '0.8377' } }]);
    expect((await renew('same-price')).quote).toEqual(original);
    prices.mockResolvedValue([{ ...shown, conversion: { ...GBP, rateDecimal: '0.85' } }]);
    await expect(renew('new-price')).rejects.toMatchObject({ code: 'REVIEW_REQUIRED' });
  });
});
