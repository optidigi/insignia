import type { CurrencyConversion } from '@insignia/application';
import { currencyExponent } from '@insignia/contracts';
import { jsonObject } from './json-object.js';

export const AUDIT_TRAIL = 'auditTrail { priceAdjustments { type value price { amount currencyCode } } }';

const RATE = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,18})?$/;
/** Shopify's conversion fee is 1.5% or 2%: a factor outside 1 to 1.05 is some other price rule. */
const FEE = /^1(?:\.0+|\.0[0-4][0-9]{0,16}|\.050*)?$/;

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

function scaled(text: string, scale: number): bigint {
  const [whole = '', fraction = ''] = text.split('.');
  return BigInt(whole + fraction.padEnd(scale, '0'));
}

/** Both amounts can be rounded: allow one new minor unit plus half an old one at this rate. More means the shown
 * rate is itself rounded, and surcharges converted with it would be wrong. */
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

/** Reads only Shopify's order: Market percentage, one conversion, fee, rounding. Anything else gives no rate,
 * never a guess. Its labels are translated and can change, so they aren't requested. */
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
