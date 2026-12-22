import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  type AdminGraphqlRead,
  createShopifyAdminGraphqlReadTransport,
  resolveStoreConversions,
  resolveVariantContext,
} from '../src/contextual-pricing.js';
import { currencyConversion } from '../src/currency-conversion.js';

type Money = { amount: string; currencyCode: string };
type Trail = { priceAdjustments: { type: string; value: unknown; label?: string; price: Partial<Money> }[] };
/** Answers of a live development store (EUR) on 22 December 2026, API 2026-10, trimmed to one price each. */
const recorded = JSON.parse(
  readFileSync(new URL('../../../test-fixtures/shopify-price-audit-trails.json', import.meta.url), 'utf8'),
) as { name: string; price: Money; auditTrail: Trail }[];
const probe = (name: string) => {
  const found = recorded.find((entry) => entry.name === name);
  if (!found) throw new Error(`no recorded price: ${name}`);
  return structuredClone(found);
};

describe('the conversion Shopify recorded for a price', () => {
  it.each([
    ['gbp', 'GBP', '0.837687', '1.02'],
    ['jpy', 'JPY', '173.094', '1.02'],
    ['gbp rounded up', 'GBP', '0.837687', '1.02'],
    ['gbp +10%', 'GBP', '0.837687', '1.02'],
    ['jpy +10%, rounded up', 'JPY', '173.094', '1.02'],
    ['zero price jpy', 'JPY', '173.094', '1.02'],
    ['fixed price in eur, shopper in gbp', 'GBP', '0.837687', '1.02'],
    ['manual rate gbp', 'GBP', '0.9', '1'],
    ['manual rate jpy, 9 decimals', 'JPY', '160.123456789', '1'],
    ['manual rate jpy, rounded up', 'JPY', '160.123456789', '1'],
    ['usd', 'USD', '1.07041', '1.02'],
    ['krw', 'KRW', '1426.66', '1.02'],
    ['huf', 'HUF', '365.435', '1.02'],
  ])('%s', (name, toCurrency, rateDecimal, feeDecimal) => {
    const { price, auditTrail } = probe(name);
    expect(currencyConversion(auditTrail, price.currencyCode)).toEqual({
      fromCurrency: 'EUR',
      toCurrency,
      rateDecimal,
      feeDecimal,
    });
  });

  it('names the currency a price list converts from, so a rate that is not the store’s is recognisable', () => {
    const { price, auditTrail } = probe('price list in gbp, shopper in eur');
    expect(currencyConversion(auditTrail, price.currencyCode)).toMatchObject({
      fromCurrency: 'GBP',
      toCurrency: 'EUR',
      rateDecimal: '1.19376',
    });
  });

  it.each(['same currency', 'same currency, -5%', 'fixed price in gbp', 'fixed price in jpy'])(
    '%s: no conversion',
    (name) => {
      const { price, auditTrail } = probe(name);
      expect(currencyConversion(auditTrail, price.currencyCode)).toBeNull();
    },
  );

  const gbp = () => probe('gbp rounded up').auditTrail;
  const change = (trail: Trail, at: number, fields: Partial<Trail['priceAdjustments'][number]>) => ({
    priceAdjustments: trail.priceAdjustments.map((step, index) => (index === at ? { ...step, ...fields } : step)),
  });
  it.each<[string, (trail: Trail) => unknown]>([
    ['no record', () => undefined],
    ['no steps', () => ({ priceAdjustments: [] })],
    ['steps that are not a list', () => ({ priceAdjustments: {} })],
    ['an unreadable step', (trail) => ({ priceAdjustments: [...trail.priceAdjustments, null] })],
    ['a step without a price currency', (trail) => change(trail, 0, { price: {} })],
    ['a numeric rate', (trail) => change(trail, 1, { value: 0.837687 })],
    ['a zero rate', (trail) => change(trail, 1, { value: '0.00' })],
    ['a negative rate', (trail) => change(trail, 1, { value: '-0.837687' })],
    ['a rate in scientific notation', (trail) => change(trail, 1, { value: '8.37687e-1' })],
    ['a rate with more decimals than are read exactly', (trail) => change(trail, 1, { value: `0.${'8'.repeat(19)}` })],
    ['a fee below 1', (trail) => change(trail, 2, { value: '0.98' })],
    ['a fee above 5%', (trail) => change(trail, 2, { value: '1.0501' })],
    ['a +10% adjustment in the shopper’s currency', (trail) => change(trail, 2, { value: '1.1' })],
    ['a fee in another currency', (trail) => change(trail, 2, { price: { currencyCode: 'EUR' } })],
    ['a rounding in another currency', (trail) => change(trail, 3, { price: { currencyCode: 'EUR' } })],
    ['a fixed price after the conversion', (trail) => change(trail, 3, { type: 'REPLACEMENT' })],
    ['a second multiplication after the fee', (trail) => change(trail, 3, { type: 'MULTIPLICATION' })],
    ['a step type Insignia does not know', (trail) => change(trail, 3, { type: 'DIVISION' })],
    ['two conversions', (trail) => change(trail, 2, { price: { currencyCode: 'USD' } })],
    ['a converted price without its amount', (trail) => change(trail, 1, { price: { currencyCode: 'GBP' } })],
    [
      'a price without its amount before the conversion',
      (trail) => change(trail, 0, { price: { currencyCode: 'EUR' } }),
    ],
    ['an amount that is not a number', (trail) => change(trail, 1, { price: { amount: 'NaN', currencyCode: 'GBP' } })],
    ['a conversion as the first step', (trail) => ({ priceAdjustments: trail.priceAdjustments.slice(1) })],
  ])('%s: no rate', (_name, broken) => {
    expect(currencyConversion(broken(gbp()), 'GBP')).toBeNull();
  });
  it('a record that ends in another currency than the price: no rate', () => {
    expect(currencyConversion(gbp(), 'USD')).toBeNull();
  });
  it.each(['1', '1.0', '1.015', '1.02', '1.05', '1.050'])('a fee of %s counts', (value) => {
    expect(currencyConversion(change(gbp(), 2, { value }), 'GBP')).toMatchObject({ feeDecimal: value });
  });
});

const scope = { shopId: 'shop', installationGeneration: '1', context: { country: 'GB' } };
const contextual = (name: string) => {
  const { price, auditTrail } = probe(name);
  return { contextualPricing: { price, auditTrail } };
};
describe('a rate that Shopify shows rounded', () => {
  const converted = (value: string, before: [string, string], after: [string, string]) =>
    currencyConversion(
      {
        priceAdjustments: [
          { type: 'REPLACEMENT', value: before[0], price: { amount: before[0], currencyCode: before[1] } },
          { type: 'MULTIPLICATION', value, price: { amount: after[0], currencyCode: after[1] } },
        ],
      },
      after[1],
    );
  // 500,000 rupiah at 0.0000508135 is €25.41; at 0.000051 it would be €25.50.
  it('is not used when it cannot explain the converted amount', () => {
    expect(converted('0.000051', ['500000.0', 'IDR'], ['25.41', 'EUR'])).toBeNull();
    expect(converted('0.0000508135', ['500000.0', 'IDR'], ['25.41', 'EUR'])).toMatchObject({
      rateDecimal: '0.0000508135',
    });
  });
  it.each<[string, [string, string], [string, string], boolean]>([
    // One minor unit of the new currency, plus half a minor unit of the old one at this rate.
    ['0.5', ['10.00', 'EUR'], ['5.01', 'GBP'], true],
    ['0.5', ['10.00', 'EUR'], ['4.99', 'GBP'], true],
    ['0.5', ['10.00', 'EUR'], ['5.02', 'GBP'], false],
    ['0.5', ['10.00', 'EUR'], ['4.98', 'GBP'], false],
    // €0.005 at 1000 yen is 5 yen: the price before can itself be rounded.
    ['1000', ['1.00', 'EUR'], ['1006.0', 'JPY'], true],
    ['1000', ['1.00', 'EUR'], ['1007.0', 'JPY'], false],
    // Half a yen at 0.01 is €0.005.
    ['0.01', ['100.0', 'JPY'], ['1.015', 'EUR'], true],
    ['0.01', ['100.0', 'JPY'], ['1.016', 'EUR'], false],
    ['0.5', ['10.00', 'XXX'], ['5.00', 'GBP'], false],
  ])('%s: %s to %s', (rate, before, after, accepted) => {
    expect(converted(rate, before, after) !== null).toBe(accepted);
  });
});

describe('reading conversions', () => {
  it('returns each variant’s own conversion with its price, in the one existing read', async () => {
    const names = ['gbp', 'fixed price in gbp'];
    const variantIds = names.map((_, index) => `gid://shopify/ProductVariant/${index + 1}`);
    const execute = vi.fn(async (_request: AdminGraphqlRead) => ({
      status: 200,
      body: {
        data: {
          nodes: names.map((name, index) => ({
            __typename: 'ProductVariant',
            id: variantIds[index],
            product: { id: 'gid://shopify/Product/9' },
            ...contextual(name),
          })),
        },
      },
    }));
    const snapshots = await resolveVariantContext(
      { ...scope, productId: 'gid://shopify/Product/9', variantIds },
      { transport: { execute } },
    );
    expect(snapshots[0]).toMatchObject({ amount: '105.48', conversion: { rateDecimal: '0.837687' } });
    expect(snapshots[1]).toMatchObject({ amount: '39.5', currencyCode: 'GBP' });
    expect(snapshots[1]).not.toHaveProperty('conversion');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0].query).toContain('auditTrail');
  });

  it('reads the store’s other products in one bounded request', async () => {
    const execute = vi.fn(async (_request: AdminGraphqlRead) => ({
      status: 200,
      body: {
        data: {
          products: {
            nodes: [
              { variants: { nodes: [contextual('fixed price in gbp')] } },
              { variants: { nodes: [] } },
              { variants: { nodes: [contextual('gbp')] } },
            ],
          },
        },
      },
    }));
    expect(await resolveStoreConversions(scope, { transport: { execute } })).toEqual([
      { fromCurrency: 'EUR', toCurrency: 'GBP', rateDecimal: '0.837687', feeDecimal: '1.02' },
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ variables: { country: 'GB' } });
    expect(execute.mock.calls[0]?.[0].query).toContain('products(first: 50)');
  });

  it('a failed or unreadable store read is a failure, never "no rate"', async () => {
    const answer = (value: { status: number; body: unknown }) => ({ transport: { execute: async () => value } });
    await expect(resolveStoreConversions(scope, answer({ status: 429, body: null }))).rejects.toMatchObject({
      kind: 'throttled',
      transient: true,
    });
    for (const data of [{}, { products: { nodes: [{}] } }])
      await expect(resolveStoreConversions(scope, answer({ status: 200, body: { data } }))).rejects.toMatchObject({
        kind: 'invalid_provider_shape',
      });
  });

  it('the transport sends both reads and refuses to mix them up', async () => {
    const sent: unknown[] = [];
    const transport = createShopifyAdminGraphqlReadTransport({
      credentials: {
        acquire: async () => ({
          kind: 'usable',
          shopDomain: 'store.myshopify.com',
          accessToken: 'synthetic-token',
          accessExpiresAt: new Date(Date.now() + 3_600_000),
        }),
      },
      fetchImpl: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({ data: { products: { nodes: [] } } });
      },
    });
    const execute = vi.fn((value: AdminGraphqlRead) => transport.execute(value));
    expect(await resolveStoreConversions(scope, { transport: { execute } })).toEqual([]);
    const request = execute.mock.calls[0]?.[0];
    expect(sent).toEqual([{ query: expect.any(String), variables: { country: 'GB' } }]);
    if (!request) throw new Error('nothing sent');
    await expect(
      transport.execute({ ...request, variables: { ids: ['gid://shopify/ProductVariant/1'], country: 'GB' } }),
    ).rejects.toMatchObject({ kind: 'invalid_request' });
  });
});
