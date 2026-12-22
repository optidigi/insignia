import { AdminCatalogProductSchema, MerchantPreferencesViewSchema, placementProductSchema } from '@insignia/contracts';
import { z } from 'zod';
import type {
  PlacementProductSnapshot,
  PlacementSetupCopyDiscovery,
  PlacementSetupCopyPorts,
} from '../placement/placement-setup-copy-dialog.tsx';
import { authenticatedJson } from '../shared/admin-request.ts';
import type { ConfigView } from '../shared/admin-view.ts';
import { createSelectedProductClient } from './selected-product-client.ts';
import { isBlankSetup, selectedProductFromConfig } from './selected-product-view.ts';

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
type Custody = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const catalogPage = z.object({
  products: z.array(AdminCatalogProductSchema).max(100),
  nextCursor: z.string().max(4096).nullable(),
});

/** A removed setup keeps the record of its earlier publications, but its product can be set up again. */
function isConfigured({ config }: ConfigView, viewCount: number): boolean {
  if (viewCount) return true;
  if (!config) return false;
  const { inEffect, revisionId, activeRevisionId } = config.publication;
  return !!inEffect || (!isBlankSetup(config.draft) && !!(revisionId || activeRevisionId));
}

/** Loads real snapshots and saves independent copies using each target's original CAS/journal. */
export function createSelectedProductCopyPorts(input: {
  storage: Custody;
  request?: Request;
}): PlacementSetupCopyPorts {
  const request = input.request ?? authenticatedJson;
  let scope: string | null = null;
  let authority: z.infer<typeof MerchantPreferencesViewSchema> | null = null;
  const entries = new Map<string, { view: ConfigView; client: ReturnType<typeof createSelectedProductClient> }>();
  const pendingIntentKey = (id: string) => `insignia:selected-copy-intent:v1:${scope}:${id}`;
  const copyCustody: Custody = {
    getItem: (key) => input.storage.getItem(`copy:${key}`),
    setItem: (key, value) => input.storage.setItem(`copy:${key}`, value),
    removeItem: (key) => input.storage.removeItem(`copy:${key}`),
  };
  const editorPending = (id: string) =>
    !!authority && !!input.storage.getItem(`insignia:selected-product-write:v1:${authority.shop}:${id}`);
  return {
    scope: () => scope,
    reportStorage: input.storage,
    async loadCatalog(signal) {
      const current = MerchantPreferencesViewSchema.parse(await request('/api/admin/preferences', { signal }));
      signal.throwIfAborted();
      authority = current;
      scope = `${authority.shop}:${authority.authority}`;
      entries.clear();
      const products: PlacementSetupCopyDiscovery[] = [],
        seen = new Set<string>(),
        cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        signal.throwIfAborted();
        const query = new URLSearchParams({ limit: '20' });
        if (cursor) query.set('cursor', cursor);
        const page = catalogPage.parse(await request(`/api/admin/products?${query}`, { signal }));
        for (const product of page.products) {
          if (seen.has(product.id)) throw new Error('Duplicate catalog product');
          seen.add(product.id);
          const state = product.configurationSummary?.state;
          products.push({
            id: product.id,
            title: product.title,
            images: product.images ?? [],
            configured: state === 'published' ? true : state === 'not_configured' ? false : null,
          });
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error('Catalog cursor did not advance');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      signal.throwIfAborted();
      return products;
    },
    async hydrate(ids, signal) {
      if (!authority) throw new Error('Load catalog before snapshots');
      const capturedAuthority = authority;
      const scopedRequest: Request = (path, init) =>
        path === '/api/admin/preferences'
          ? Promise.resolve(capturedAuthority)
          : request(path, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      const selected = [...new Set(ids)];
      const products: PlacementProductSnapshot[] = [];
      let index = 0;
      const completed = await Promise.allSettled(
        Array.from({ length: Math.min(4, selected.length) }, async () => {
          while (index < selected.length) {
            signal.throwIfAborted();
            const id = selected[index++];
            if (!id) break;
            try {
              const client = createSelectedProductClient({
                productId: id,
                storage: copyCustody,
                request: scopedRequest,
              });
              const view = await client.load();
              signal.throwIfAborted();
              if (authority !== capturedAuthority) throw new Error('Copy scope changed');
              entries.set(id, { view, client });
              products.push({ id, product: selectedProductFromConfig(view) });
            } catch {
              signal.throwIfAborted();
              products.push({ id, product: null });
            }
          }
        }),
      );
      const failed = completed.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      signal.throwIfAborted();
      return products;
    },
    inspect(product) {
      const entry = entries.get(product.id);
      if (!entry) return { product, readiness: 'unavailable' };
      if (entry.view.product.isGiftCard || editorPending(product.id)) return { product, readiness: 'unavailable' };
      if (entry.client.hasPending()) {
        if (!input.storage.getItem(pendingIntentKey(product.id))) return { product, readiness: 'unavailable' };
        // This represents only a resumable copy intent; save() may replay that exact request, never replace it.
        return { product: { ...product, views: [] }, readiness: 'ready' };
      }
      const value = selectedProductFromConfig(entry.view);
      return {
        product: value,
        readiness: isConfigured(entry.view, value.views.length) ? 'configured' : 'ready',
      };
    },
    async save(value, intent) {
      const product = placementProductSchema.parse(value);
      const entry = entries.get(product.id);
      if (!entry || !authority) throw new Error('Load the target before copying');
      const current = MerchantPreferencesViewSchema.parse(await request('/api/admin/preferences'));
      if (current.shop !== authority.shop || current.authority !== authority.authority)
        throw new Error('Copy authority changed; reopen the dialog');
      if (editorPending(product.id)) throw new Error('Reconcile the target editor write before copying');
      const signature = JSON.stringify(intent);
      if (entry.client.hasPending()) {
        if (input.storage.getItem(pendingIntentKey(product.id)) !== signature)
          throw new Error('Resolve the original copy intent before changing source or options');
        entry.view = await entry.client.retry();
        if (!entry.client.hasPending()) input.storage.removeItem(pendingIntentKey(product.id));
        return;
      }
      const before = selectedProductFromConfig(entry.view);
      if (isConfigured(entry.view, before.views.length)) throw new Error('Target is already configured');
      input.storage.setItem(pendingIntentKey(product.id), signature);
      // Copy is an explicit independent snapshot, not inferred catalog inheritance.
      entry.view = await entry.client.save({ version: 'selected-product-setup-v1', product, methodBindings: {} });
      if (!entry.client.hasPending()) input.storage.removeItem(pendingIntentKey(product.id));
    },
  };
}
