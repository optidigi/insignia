/** "7,5" and "7.5" mean the same; anything ambiguous is rejected, so no field stores another number than the one
 * typed. */
const decimal = /^(0|[1-9]\d*)(?:[.,](\d+))?$/;

export type DecimalParts = { integer: string; fraction: string };

export function parseDecimalText(value: string): DecimalParts | null {
  const match = decimal.exec(value.trim());
  return match?.[1] === undefined ? null : { integer: match[1], fraction: match[2] ?? '' };
}

export function parseDecimalNumber(value: string): number | null {
  const parts = parseDecimalText(value);
  if (!parts) return null;
  const number = Number(parts.fraction ? `${parts.integer}.${parts.fraction}` : parts.integer);
  return Number.isFinite(number) ? number : null;
}

/** Invalid text is returned unchanged, so it can never turn into a number. */
export function canonicalDecimalText(value: string): string {
  const parts = parseDecimalText(value);
  return parts ? (parts.fraction ? `${parts.integer}.${parts.fraction}` : parts.integer) : value;
}

export function percentText(fraction: number): string {
  return String(Math.round(fraction * 1000) / 10);
}

export type ShownPercents = Map<string, number>;

/** The browser's undo can bring a shown text back much later. */
export function rememberShownPercent(shown: ShownPercents, field: string, fraction: number): void {
  shown.set(`${field} ${percentText(fraction)}`, fraction);
}

export function percentFraction(shown: ShownPercents, field: string, text: string): number | null {
  const number = parseDecimalNumber(text);
  return number === null ? null : (shown.get(`${field} ${canonicalDecimalText(text)}`) ?? number / 100);
}

/** A price needs its currency: `en-NL` writes 62,5 but €5.00, `en-DK` €5.00 but 5,00 US$. */
export function decimalSeparator(formatLocale: string, currency?: string): '.' | ',' {
  const separator = new Intl.NumberFormat(formatLocale, {
    ...(currency ? { style: 'currency', currency } : {}),
    minimumFractionDigits: 1,
  })
    .formatToParts(1.5)
    .find(({ type }) => type === 'decimal')?.value;
  return separator === ',' ? ',' : '.';
}

export function localizedDecimalText(value: string, formatLocale: string, currency?: string): string {
  if (!parseDecimalText(value)) return value;
  return canonicalDecimalText(value).replace('.', decimalSeparator(formatLocale, currency));
}
