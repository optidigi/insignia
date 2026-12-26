export function itemCount(count: number, localeOrFormat: string | ((count: number) => string)) {
  const format = typeof localeOrFormat === 'string' ? new Intl.NumberFormat(localeOrFormat).format : localeOrFormat;
  return { count, formattedCount: format(count) };
}
