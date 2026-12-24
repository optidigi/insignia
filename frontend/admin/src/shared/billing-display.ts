/** Provider decimals remain exact; language only changes their presentation. */
function decimal(amount: string, locale: string, options: Intl.NumberFormatOptions, minimumDigits: number): string {
  const match = /^(\d+)(?:\.(\d{1,20}))?$/.exec(amount);
  if (!match?.[1]) throw new RangeError('Invalid billing decimal');
  const whole = BigInt(match[1]);
  // Padding with zeros keeps the value exact: Shopify's "0.0" reads as USD 0.00.
  const fraction = (match[2] ?? '').padEnd(minimumDigits, '0');
  const digits = fraction.length;
  const localizedFraction = digits
    ? new Intl.NumberFormat(locale, {
        useGrouping: false,
        minimumIntegerDigits: digits,
        maximumFractionDigits: 0,
      }).format(BigInt(fraction))
    : '';
  return new Intl.NumberFormat(locale, {
    ...options,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
    .formatToParts(whole)
    .map((part) => (part.type === 'fraction' ? localizedFraction : part.value))
    .join('');
}

/** A provider price of exactly zero, such as Insignia Free's: shown as Free rather than as an amount. */
export const isFreeAmount = (amount: string): boolean => /^0+(?:\.0+)?$/.test(amount);

/** The day a plan, trial or billing period ends or starts, in the store's own time zone. */
export function billingDate(value: string, locale: string, timeZone = 'UTC'): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone }).format(new Date(value));
}

export function billingMoney(amount: string, currency: string, locale: string): string {
  const options: Intl.NumberFormatOptions = { style: 'currency', currency, currencyDisplay: 'code' };
  const minorDigits = new Intl.NumberFormat(locale, options).resolvedOptions().minimumFractionDigits ?? 0;
  return decimal(amount, locale, options, minorDigits);
}
