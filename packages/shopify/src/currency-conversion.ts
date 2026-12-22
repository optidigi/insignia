import type { CurrencyConversion } from '@insignia/application';
import { currencyExponent } from '@insignia/contracts';
import { jsonObject } from './json-object.js';

/** Shopify's record of how it made a contextual price. Selected in both contextual-pricing queries. */
export const AUDIT_TRAIL = 'auditTrail { priceAdjustments { type value price { amount currencyCode } } }';

const RATE = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,18})?$/;
/** 1 to 1.05: Shopify's conversion fee is 1.5% or 2%. A factor outside this is some other price rule. */
const FEE = /^1(?:\.0+|\.0[0-4][0-9]{0,16}|\.050*)?$/;

/** Shopify's amounts: up to 6 decimals is more than any currency has. */
const AMOUNT = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,6})?$/;

type Step = { type: string; value: unknown; currency: string; amount: unknown };

function steps(auditTrail: unknown): Step[] | null {
  const adjustments = jsonObject(auditTrail)?.priceAdjustments;
  if (!Array.isArray(adjustments)) return null;
  const result: Step[] = [];
  for (const entry of adjustments) {
    const adjustment = jsonObject(entry);
    const price = jsonObject(adjustment?.price);
    const currency = price?.currencyCode;
    if (typeof adjustment?.type !== 'string' || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))
      return null;
    result.push({ type: adjustment.type, value: adjustment.value, currency, amount: price?.amount });
  }
  return result;
}

/** A decimal text as a whole number of units of 10^-scale; the caller's pattern bounds its decimals. */
function scaled(text: string, scale: number): bigint {
  const [whole = '', fraction = ''] = text.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
}

/**
 * Whether the shown rate explains the converted amount. Both amounts can be rounded, so the difference may be one minor
 * unit of the new currency plus half a minor unit of the old one at this rate. More means the rate itself is shown
 * rounded, as a small one cut to six decimals would be, and surcharges converted with it would be wrong.
 */
function explains(rate: string, before: Step, after: Step): boolean {
  const from = currencyExponent(before.currency);
  const to = currencyExponent(after.currency);
  if (from === undefined || to === undefined) return false;
  if (typeof before.amount !== 'string' || typeof after.amount !== 'string') return false;
  if (!AMOUNT.test(before.amount) || !AMOUNT.test(after.amount)) return false;
  const exactRate = scaled(rate, 18);
  const difference = scaled(before.amount, 6) * exactRate - scaled(after.amount, 24);
  const allowed = 10n ** BigInt(24 - to) + 5n * 10n ** BigInt(5 - from) * exactRate;
  return (difference < 0n ? -difference : difference) <= allowed;
}

/**
 * The rate Shopify converted this price with, or null when the record doesn't show exactly one. Shopify first applies
 * a Market's percentage in the price's own currency, then converts by one MULTIPLICATION whose price is in the next
 * currency, then multiplies by its conversion fee, if it charges one, and last adds a rounding. Only that order is
 * read. A second conversion, a fixed price or a further multiplication after it, an unexpected fee, or a rate that
 * doesn't explain the converted amount gives no rate: a rate is never guessed. Shopify's labels are translated texts
 * that can change, so they are not even requested.
 */
export function currencyConversion(auditTrail: unknown, priceCurrency: string): CurrencyConversion | null {
  const trail = steps(auditTrail);
  if (!trail) return null;
  const conversions = trail.flatMap((step, index) =>
    step.type === 'MULTIPLICATION' && index > 0 && step.currency !== trail[index - 1]?.currency ? [index] : [],
  );
  const [at] = conversions;
  if (at === undefined || conversions.length !== 1) return null;
  const before = trail[at - 1];
  const converted = trail[at];
  const rate = converted?.value;
  const after = trail.slice(at + 1);
  const fee = after[0]?.type === 'MULTIPLICATION' ? after.shift()?.value : '1';
  if (
    !before ||
    !converted ||
    typeof rate !== 'string' ||
    !RATE.test(rate) ||
    !/[1-9]/.test(rate) ||
    typeof fee !== 'string' ||
    !FEE.test(fee) ||
    after.some((step) => step.type !== 'ADDITION') ||
    trail.slice(at).some((step) => step.currency !== priceCurrency) ||
    !explains(rate, before, converted)
  )
    return null;
  return { fromCurrency: before.currency, toCurrency: priceCurrency, rateDecimal: rate, feeDecimal: fee };
}
