import type { EditorMethod, PlacementProduct } from '@insignia/contracts';
import type { MethodConfiguration } from '../methods/method-configuration.mts';
export type PlacementMethodCatalog = { methods: MethodConfiguration[] };

const methodName = (name: string) => name.trim().toLocaleLowerCase();

/**
 * Existing product snapshots win. Every library method is available on every product (owner decision, 18 Nov 2026).
 * Method names are unique in the dialog (as when adding a product method), so a library method
 * named like a product snapshot under another ID is not offered as a second identical row.
 */
export function availablePlacementMethods(product: PlacementProduct, catalog: PlacementMethodCatalog): EditorMethod[] {
  const methods = new Map(product.methods.map((method) => [method.id, structuredClone(method)]));
  const names = new Set(product.methods.map((method) => methodName(method.name)));
  for (const method of catalog.methods) {
    if (methods.has(method.id) || names.has(methodName(method.name))) continue;
    methods.set(method.id, {
      id: method.id,
      name: method.name,
      pricing: method.pricing,
      amount: method.amount,
      explanation: method.explanation,
      ...(method.translations ? { translations: method.translations } : {}),
    });
  }
  return [...methods.values()];
}

/** Import confirmed choices. Only explicitly edited selected product copies may replace existing defaults. */
export function importPlacementMethods(
  product: PlacementProduct,
  selectedIds: readonly string[],
  choices: readonly EditorMethod[],
  editedIds: readonly string[] = [],
): PlacementProduct {
  const methods = new Map(product.methods.map((method) => [method.id, method]));
  for (const id of selectedIds) {
    if (methods.has(id) && !editedIds.includes(id)) continue;
    const method = choices.find((candidate) => candidate.id === id);
    if (!method) throw new Error('Choose methods available for this product.');
    methods.set(id, structuredClone(method));
  }
  return { ...product, methods: [...methods.values()] };
}
