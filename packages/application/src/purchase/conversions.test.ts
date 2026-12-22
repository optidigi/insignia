import { expect, it, vi } from 'vitest';
import { config, group, quoteFixture, request } from '../../test/quote-fixture.js';
import { proposeQuote } from '../quote/accept-quote.js';
import { orderPriceDiffers, purchaseConversions } from './conversions.js';

const placements = ['front', 'back', 'sleeve'];
/** A quote for two designs: one on front and sleeve, one on the back; sold in yen by a store in dollars. */
async function yenQuote(rateDecimal: string, feeDecimal: string) {
  const { ports } = quoteFixture();
  const [placement] = config.placements;
  const [rule] = config.pricingRules;
  const [snapshot] = await ports.catalog.resolveVariantContext({} as never);
  if (!placement || !rule || !snapshot) throw new Error('fixture unavailable');
  const prices = { front: '5.00', back: '3.50', sleeve: '0.00' } as Record<string, string>;
  const priced = {
    ...config,
    placements: placements.map((id) => ({ ...placement, id })),
    pricingRules: placements.map((id) => ({
      ...rule,
      id,
      scope: { ...rule.scope, placementId: id },
      rate: { kind: 'fixed' as const, amount: { shopDecimal: prices[id] ?? '', presentmentOverrides: [] } },
    })),
  };
  vi.mocked(ports.publication.getEffective).mockResolvedValue({ config: priced, configId: 'cfg', operationId: 'op' });
  const conversion = { fromCurrency: 'USD', toCurrency: 'JPY', rateDecimal, feeDecimal };
  vi.mocked(ports.catalog.resolveVariantContext).mockResolvedValue([
    { ...snapshot, amount: '1500.0', currencyCode: 'JPY', conversion },
  ]);
  ports.currency = { exponent: (code) => (code === 'JPY' ? 0 : 2) };
  const design = (ids: string[]) => ({
    group: {
      ...group,
      design: {
        ...group.design,
        placements: group.design.placements.flatMap((p) => ids.map((placementId) => ({ ...p, placementId }))),
      },
    },
    sellingPlanId: null,
  });
  const { quote } = await proposeQuote({ ...request, groups: [design(['front', 'sleeve']), design(['back'])] }, ports);
  const back = quote.economics.groups.findIndex((entry) => entry.unitComponents.length === 1);
  return { economics: { economics: quote.economics }, back, front: 1 - back };
}
type Economics = Awaited<ReturnType<typeof yenQuote>>['economics'];
const lines = ({ economics }: Economics, ...indexes: number[]) =>
  indexes.map((lineIndex) => ({ lineIndex, unitPriceMinor: economics.lines[lineIndex]?.unitPriceMinor ?? '' }));

it('shows each surcharge the shopper paid, as entered, with the full rate; never a free one', async () => {
  const { economics, front, back } = await yenQuote('173.094', '1.02');
  const five = { shopCurrency: 'USD', shopExponent: 2, shopMinor: '500', rate: '176.55588', minor: '883' };
  const threeFifty = { ...five, shopMinor: '350', minor: '618' };
  expect(purchaseConversions([{ economics, lines: lines(economics, front) }])).toEqual([five]);
  expect(purchaseConversions([{ economics, lines: lines(economics, back) }])).toEqual([threeFifty]);
  const all = { economics, lines: lines(economics, 0, 1) };
  expect(purchaseConversions([all, all])).toHaveLength(2);
  const { economics: later } = await yenQuote('180', '1');
  expect(purchaseConversions([all, { economics: later, lines: lines(later, front) }])).toContainEqual({
    ...five,
    rate: '180',
    minor: '900',
  });
});

it('shows nothing for an order in the store’s own currency or stored before conversion existed', async () => {
  const { quote } = await proposeQuote(request, quoteFixture().ports);
  for (const economics of [{ economics: quote.economics }, {}, null])
    expect(purchaseConversions([{ economics, lines: [{ lineIndex: 0, unitPriceMinor: '1' }] }])).toEqual([]);
});

it('shows no surcharge for a line whose price staff changed in a draft', async () => {
  const { economics, front, back } = await yenQuote('173.094', '1.02');
  const changed = lines(economics, front).map((line) => ({ ...line, unitPriceMinor: '1' }));
  expect(purchaseConversions([{ economics, lines: [...changed, ...lines(economics, back)] }])).toMatchObject([
    { shopMinor: '350' },
  ]);
  expect(orderPriceDiffers([{ economics, lines: [...changed, ...lines(economics, back)] }])).toBe(true);
  expect(orderPriceDiffers([{ economics, lines: lines(economics, front, back) }])).toBe(false);
  expect(orderPriceDiffers([{ economics: null, lines: changed }]), 'no stored price to compare').toBe(false);
});
