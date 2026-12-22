/**
 * The one owner of merchant decimal text. A merchant may type either "." or "," as the decimal separator
 * ("7,5" and "7.5" mean the same amount); anything ambiguous or unreadable ("1.234,5", "7,5,0", "1e3", letters,
 * signs) is rejected so no field can silently store a different number than the one typed.
 */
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

/** Valid text becomes its dot-separated form; invalid text is returned unchanged so it can never turn into a number. */
export function canonicalDecimalText(value: string): string {
  const parts = parseDecimalText(value);
  return parts ? (parts.fraction ? `${parts.integer}.${parts.fraction}` : parts.integer) : value;
}

/** The text a percentage field shows for a stored fraction: rounded to one decimal, so the fraction can be more exact. */
export function percentText(fraction: number): string {
  return String(Math.round(fraction * 1000) / 10);
}

/** The exact fraction behind each text a percentage field showed, by field and text. */
export type ShownPercents = Map<string, number>;

/** Called on an edit, with the fraction the field showed: the browser's undo can bring that text back much later. */
export function rememberShownPercent(shown: ShownPercents, field: string, fraction: number): void {
  shown.set(`${field} ${percentText(fraction)}`, fraction);
}

/** Text the field showed means the exact fraction it stood for; any other text is the typed number. */
export function percentFraction(shown: ShownPercents, field: string, text: string): number | null {
  const number = parseDecimalNumber(text);
  return number === null ? null : (shown.get(`${field} ${canonicalDecimalText(text)}`) ?? number / 100);
}

/** The decimal separator of the app's number format. A price needs its currency: `en-NL` writes 62,5 but €5.00, and
 * `en-DK` writes €5.00 but 5,00 US$. */
export function decimalSeparator(formatLocale: string, currency?: string): '.' | ',' {
  const separator = new Intl.NumberFormat(formatLocale, {
    ...(currency ? { style: 'currency', currency } : {}),
    minimumFractionDigits: 1,
  })
    .formatToParts(1.5)
    .find(({ type }) => type === 'decimal')?.value;
  return separator === ',' ? ',' : '.';
}

/** Readable decimal text with the separator of the app's number format. The digits never change, and invalid text is
 * kept. */
export function localizedDecimalText(value: string, formatLocale: string, currency?: string): string {
  if (!parseDecimalText(value)) return value;
  return canonicalDecimalText(value).replace('.', decimalSeparator(formatLocale, currency));
}
