export function itemCount(count: number, formatLocale: string) {
  return { count, formattedCount: new Intl.NumberFormat(formatLocale).format(count) };
}
