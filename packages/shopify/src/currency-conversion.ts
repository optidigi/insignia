import type { CurrencyConversion } from '@insignia/application';
import { jsonObject } from './json-object.js';

/** Shopify's record of how it made a contextual price. Selected in both contextual-pricing queries. */
export const AUDIT_TRAIL = 'auditTrail { priceAdjustments { type value price { currencyCode } } }';

const RATE = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,18})?$/;
/** 1 to 1.05: Shopify's conversion fee is 1.5% or 2%. A factor outside this is some other price rule. */
const FEE = /^1(?:\.0+|\.0[0-4][0-9]{0,16}|\.050*)?$/;

type Step = { type: string; value: unknown; currency: string };

function steps(auditTrail: unknown): Step[] | null {
  const adjustments = jsonObject(auditTrail)?.priceAdjustments;
  if (!Array.isArray(adjustments)) return null;
  const result: Step[] = [];
  for (const entry of adjustments) {
    const adjustment = jsonObject(entry);
    const currency = jsonObject(adjustment?.price)?.currencyCode;
    if (typeof adjustment?.type !== 'string' || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))
      return null;
    result.push({ type: adjustment.type, value: adjustment.value, currency });
  }
  return result;
}

/**
 * The rate Shopify converted this price with, or null when the record doesn't show exactly one. Shopify first applies
 * a Market's percentage in the price's own currency, then converts by one MULTIPLICATION whose price is in the next
 * currency, then multiplies by its conversion fee, if it charges one, and last adds a rounding. Only that order is
 * read. A second conversion, a fixed price or a further multiplication after it, or an unexpected fee gives no rate:
 * a rate is never guessed. Shopify's labels are translated texts that can change, so they are not even requested.
 */
export function currencyConversion(auditTrail: unknown, priceCurrency: string): CurrencyConversion | null {
  const trail = steps(auditTrail);
  if (!trail) return null;
  const conversions = trail.flatMap((step, index) =>
    step.type === 'MULTIPLICATION' && index > 0 && step.currency !== trail[index - 1]?.currency ? [index] : [],
  );
  const [at] = conversions;
  if (at === undefined || conversions.length !== 1) return null;
  const from = trail[at - 1]?.currency;
  const rate = trail[at]?.value;
  const after = trail.slice(at + 1);
  const fee = after[0]?.type === 'MULTIPLICATION' ? after.shift()?.value : '1';
  if (
    from === undefined ||
    typeof rate !== 'string' ||
    !RATE.test(rate) ||
    !/[1-9]/.test(rate) ||
    typeof fee !== 'string' ||
    !FEE.test(fee) ||
    after.some((step) => step.type !== 'ADDITION') ||
    trail.slice(at).some((step) => step.currency !== priceCurrency)
  )
    return null;
  return { fromCurrency: from, toCurrency: priceCurrency, rateDecimal: rate, feeDecimal: fee };
}
