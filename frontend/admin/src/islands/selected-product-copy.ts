import {
  MerchantDraftSchema,
  MerchantPreferencesViewSchema,
  MethodCatalogViewSchema,
  placementProductSchema,
} from '@insignia/contracts';
import type { z } from 'zod';
import type { PlacementProductSnapshot, PlacementSetupCopyPorts } from '../placement/placement-setup-copy-dialog.tsx';
import { authenticatedJson } from '../shared/admin-request.ts';
import type { ConfigView } from '../shared/admin-view.ts';
import { copyableBindings } from './selected-product-bindings.ts';
import { createSelectedProductClient } from './selected-product-client.ts';
import { createSelectedProductMedia } from './selected-product-media.ts';
import { isBlankSetup, selectedProductFromConfig } from './selected-product-view.ts';

/** An image that always fails, so that the page shows its own fallback. */
const UNREADABLE_PHOTO = 'data:,';
type Request = (path: string, init?: RequestInit) => Promise<unknown>;
type Custody = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** A removed setup keeps the record of its earlier publications, but its product can be set up again. */
function isConfigured({ config }: ConfigView, viewCount: number): boolean {
  if (viewCount) return true;
  if (!config) return false;
  const { inEffect, revisionId, activeRevisionId } = config.publication;
  return !!inEffect || (!isBlankSetup(config.draft) && !!(revisionId || activeRevisionId));
}

const methodLinks = ({ config }: ConfigView) =>
  (config && MerchantDraftSchema.parse(config.draft).selectedSetup?.methodBindings) || {};

export function createSelectedProductCopyPorts(input: {
  storage: Custody;
  request?: Request;
}): PlacementSetupCopyPorts {
  const request = input.request ?? authenticatedJson;
  let scope: string | null = null;
  let authority: z.infer<typeof MerchantPreferencesViewSchema> | null = null;
  let methods: z.infer<typeof MethodCatalogViewSchema> | null = null;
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
    async load(signal) {
      const current = MerchantPreferencesViewSchema.parse(await request('/api/admin/preferences', { signal }));
      signal.throwIfAborted();
      authority = current;
      scope = `${authority.shop}:${authority.authority}`;
      methods = null;
      entries.clear();
    },
    async hydrate(ids, signal) {
      if (!authority) throw new Error('Load the store before snapshots');
      const capturedAuthority = authority;
      // The signal ends this read only: the later save must not be cut off halfway.
      let reading = true;
      const scopedRequest: Request = (path, init) => {
        if (path === '/api/admin/preferences') return Promise.resolve(capturedAuthority);
        if (!reading) return request(path, init);
        return request(path, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      };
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
      reading = false;
      return products;
    },
    inspect(product) {
      const entry = entries.get(product.id);
      if (!entry) return { product, readiness: 'unavailable' };
      if (entry.view.product.isGiftCard || editorPending(product.id)) return { product, readiness: 'unavailable' };
      if (entry.client.hasPending()) {
        if (!input.storage.getItem(pendingIntentKey(product.id))) return { product, readiness: 'unavailable' };
        // A resumable copy intent only: save() may replay that exact request, never replace it.
        return { product: { ...product, views: [] }, readiness: 'ready' };
      }
      const value = selectedProductFromConfig(entry.view);
      return {
        product: value,
        readiness: isConfigured(entry.view, value.views.length) ? 'configured' : 'ready',
        links: methodLinks(entry.view),
      };
    },
    showPhotos(product, signal, show) {
      const media = createSelectedProductMedia(product.id, null, { request });
      signal.addEventListener('abort', media.dispose);
      const uploads = product.images.filter(({ id }) => id.startsWith('upload_'));
      const urls = new Map(uploads.map(({ url }) => [url, '']));
      const shown = (url: string) => urls.get(url) ?? url;
      const display = () =>
        show({
          ...product,
          images: product.images.map((image) => ({ ...image, url: shown(image.url) })),
          views: product.views.map((view) => ({ ...view, imageUrl: shown(view.imageUrl) })),
        });
      display();
      for (const upload of uploads) {
        if (upload !== product.images[0] && !product.views.some((view) => view.imageUrl === upload.url)) continue;
        void media
          .hydrate([upload])
          .then(
            ([image]) => image?.url,
            () => undefined,
          )
          .then((url) => {
            if (signal.aborted) return;
            urls.set(upload.url, url ?? UNREADABLE_PHOTO);
            display();
          });
      }
    },
    async save(value, intent, links) {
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
      if (Object.keys(links).length)
        methods ??= MethodCatalogViewSchema.parse(await request('/api/admin/methods?view=catalog'));
      const methodBindings = methods ? copyableBindings(links, methodLinks(entry.view), methods) : {};
      input.storage.setItem(pendingIntentKey(product.id), signature);
      entry.view = await entry.client.save({ version: 'selected-product-setup-v1', product, methodBindings });
      if (!entry.client.hasPending()) input.storage.removeItem(pendingIntentKey(product.id));
    },
  };
}
