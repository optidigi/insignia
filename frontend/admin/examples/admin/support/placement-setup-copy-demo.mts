/** Explicit loopback-only adapter for the selected shared copy dialog. */

import type { PlacementSetupCopyPorts } from '../../../src/placement/placement-setup-copy-dialog.tsx';
import { type PlacementProduct, placementProductSchema } from '../../../src/placement/placement-workflow-model.mts';
import {
  inspectPlacementPreviewState,
  readPlacementPreviewProduct,
  readPlacementPreviewState,
  readPlacementSetupExample,
  writePlacementPreviewProduct,
} from './placement-preview-storage.mts';
import { applyPlacementSetupExample } from './placement-workflow-examples.mts';

export function createDemoPlacementSetupCopyPorts(): PlacementSetupCopyPorts {
  const example = readPlacementSetupExample();
  let reportStorage: PlacementSetupCopyPorts['reportStorage'] = null;
  try {
    reportStorage = sessionStorage;
  } catch {
    /* Demo explicitly exposes unavailable custody. */
  }
  let catalog: PlacementProduct[] = [];
  function inspect(product: PlacementProduct): ReturnType<PlacementSetupCopyPorts['inspect']> {
    const original = catalog.find((entry) => entry.id === product.id) ?? product;
    const inspection = inspectPlacementPreviewState(example, product.id);
    if (inspection.status === 'malformed' || inspection.status === 'unavailable')
      return { product, readiness: 'unavailable' };
    const saved = readPlacementPreviewProduct(example, product.id);
    const value = saved
      ? { ...saved, title: product.title, images: saved.images.map((image) => ({ ...image })) }
      : applyPlacementSetupExample(original, example);
    if (new Set(value.methods.map((method) => method.id)).size !== value.methods.length)
      return { product: value, readiness: 'unavailable' };
    const state = readPlacementPreviewState(example, product.id);
    return { product: value, readiness: value.views.length > 0 || state?.published ? 'configured' : 'ready' };
  }
  return {
    scope: () => example,
    reportStorage,
    async load(signal) {
      const response = await fetch('/__preview/placement-workflow/catalog', {
        signal,
        headers: { accept: 'application/json' },
      });
      if (!response.ok) throw new Error('Demo catalog unavailable');
      catalog = placementProductSchema.array().parse(await response.json());
      const host = globalThis as unknown as { shopify?: { resourcePicker?: unknown } };
      if (host.shopify?.resourcePicker) return;
      // The demo has no Shopify: this stand-in shows no window and answers with the products still without a setup.
      host.shopify = {
        ...host.shopify,
        resourcePicker: async () => {
          const ready = catalog.filter((product) => inspect(product).readiness === 'ready');
          return (ready.length ? ready : catalog).map(({ id, title, images }) => ({
            id,
            title,
            images: images.map(({ url }) => ({ originalSrc: url })),
          }));
        },
      };
    },
    async hydrate(ids, signal) {
      signal.throwIfAborted();
      return ids.map((id) => {
        const product = catalog.find((product) => product.id === id);
        const inspected = product ? inspect(product) : null;
        return { id, product: inspected && inspected.readiness !== 'unavailable' ? inspected.product : null };
      });
    },
    inspect,
    async save(product) {
      if (!writePlacementPreviewProduct(example, product))
        throw Object.assign(new Error('Demo save unavailable'), { code: 'storage-write-failed' });
    },
  };
}
