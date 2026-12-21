/** The store currency an admin answer names when Insignia doesn't support it (spec §15: USD and EUR only); null when
 * it is supported, or the answer names none. */
export function unsupportedShopCurrency(currency: unknown): string | null {
  return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) && currency !== 'USD' && currency !== 'EUR'
    ? currency
    : null;
}

/** The same for a raw method catalog answer: its schema admits supported currencies only, so ask before parsing. */
export function unsupportedCatalogCurrency(catalog: unknown): string | null {
  return catalog && typeof catalog === 'object' && 'currency' in catalog
    ? unsupportedShopCurrency(catalog.currency)
    : null;
}
