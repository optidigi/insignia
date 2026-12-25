import { currencyExponent } from '@insignia/cart-authorization';
import { FX_RESOLUTION_VERSION, type FxResolution, parseMinor } from '@insignia/domain';
import type { AcceptedQuote } from '../quote/accept-quote.js';

export type PurchaseConversion = {
  shopCurrency: string;
  shopExponent: number;
  shopMinor: string;
  /** Rate times fee, unrounded. */
  rate: string;
  minor: string;
};

function multipliedRate({ rateDecimal, feeDecimal }: FxResolution): string {
  const [rate = '', rateFraction = ''] = rateDecimal.split('.');
  const [fee = '', feeFraction = ''] = feeDecimal.split('.');
  const decimals = rateFraction.length + feeFraction.length;
  const digits = (BigInt(rate + rateFraction) * BigInt(fee + feeFraction)).toString().padStart(decimals + 1, '0');
  const at = digits.length - decimals;
  const fraction = digits.slice(at).replace(/0+$/, '');
  return fraction ? `${digits.slice(0, at)}.${fraction}` : digits.slice(0, at);
}

type PricedBinding = {
  economics: unknown;
  lines: readonly { lineIndex: number; unitPriceMinor: string }[];
};
const acceptedEconomics = (binding: PricedBinding) =>
  (binding.economics as { economics?: AcceptedQuote['economics'] } | null)?.economics;

/** Only an order made from a draft can charge another price than the shopper accepted. */
export function orderPriceDiffers(bindings: readonly PricedBinding[]): boolean {
  return bindings.some((binding) => {
    const accepted = acceptedEconomics(binding)?.lines;
    return binding.lines.some(
      (line) => accepted?.[line.lineIndex] && accepted[line.lineIndex]?.unitPriceMinor !== line.unitPriceMinor,
    );
  });
}

/** A line whose price differs from the accepted one was not charged the signed surcharge. */
export function purchaseConversions(bindings: readonly PricedBinding[]): PurchaseConversion[] {
  const found = new Map<string, PurchaseConversion>();
  for (const binding of bindings) {
    const economics = acceptedEconomics(binding);
    const fx = economics?.fx;
    // Orders from before conversion have no fx.
    if (!economics || fx?.version !== FX_RESOLUTION_VERSION) continue;
    const shopExponent = currencyExponent(fx.fromCurrency);
    if (shopExponent === undefined) continue;
    const ordered = new Set(
      binding.lines
        .filter((line) => line.unitPriceMinor === economics.lines[line.lineIndex]?.unitPriceMinor)
        .map((line) => line.lineIndex),
    );
    let lineIndex = 0;
    for (const group of economics.groups) {
      // Signed lines are numbered in the order of the groups' buckets.
      const lines = group.variants.flatMap((variant) => variant.buckets.map(() => lineIndex++));
      if (!lines.some((line) => ordered.has(line))) continue;
      for (const component of group.unitComponents) {
        const shopMinor = parseMinor(component.sourceDecimal, shopExponent).toString();
        if (component.resolution !== 'fx' || shopMinor === '0') continue;
        const conversion: PurchaseConversion = {
          shopCurrency: fx.fromCurrency,
          shopExponent,
          shopMinor,
          rate: multipliedRate(fx),
          minor: component.resolvedMinor,
        };
        found.set(JSON.stringify(conversion), conversion);
      }
    }
  }
  return [...found.values()];
}
