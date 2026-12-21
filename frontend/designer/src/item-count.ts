/** The values every item-count message takes: `count` picks the plural form, `formattedCount` is shown grouped. */
export function itemCount(count: number, formatLocale: string) {
  return { count, formattedCount: new Intl.NumberFormat(formatLocale).format(count) };
}
