import type { CatalogProduct } from './admin-view.js';

const configurationLabels = {
  draft: 'Draft',
  published: 'Published',
  unavailable: 'Unavailable',
};

function cell(value: string): string {
  // Quoting alone does not stop spreadsheets from evaluating a formula.
  const safe = /^[\s\uFEFF]*[=+@-]/u.test(value) || /^[\t\r\n]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Shopify's variant total; without it, a truncated vector only proves more than were read. */
export function productVariantCount(product: CatalogProduct): { count: number; atLeast: boolean } {
  if (product.variantsCount)
    return { count: product.variantsCount.count, atLeast: product.variantsCount.precision === 'AT_LEAST' };
  return product.variantsTruncated
    ? { count: product.variants.length + 1, atLeast: true }
    : { count: product.variants.length, atLeast: false };
}

/** Snapshot of the selected loaded products, not a complete configuration backup. */
export function productConfigurationCsv(products: readonly CatalogProduct[]): string {
  const rows = [
    [
      'Shopify product ID',
      'Title',
      'Configuration',
      'Methods',
      'Print locations',
      'Variant count',
      'Variants truncated',
    ],
    ...products.map((product) => {
      const summary = product.configurationSummary;
      const variants = productVariantCount(product);
      return [
        product.id,
        product.title,
        summary?.state === 'draft' || summary?.state === 'published'
          ? configurationLabels[summary.state]
          : 'Unavailable',
        summary?.methods?.join('; ') ?? 'Unavailable',
        summary?.locations?.join('; ') ?? 'Unavailable',
        String(variants.count),
        variants.atLeast ? 'Yes' : 'No',
      ];
    }),
  ];
  return `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}
