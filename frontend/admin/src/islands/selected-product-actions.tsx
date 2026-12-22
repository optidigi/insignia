import { MerchantDraftSchema } from '@insignia/contracts';
import { render } from 'preact';
import { type CustomerPreviewFailure, previewInStore } from '../placement/placement-customer-preview.mts';
import { placementDraftEqual } from '../placement/placement-draft.mts';
import PlacementSetupCopyDialog from '../placement/placement-setup-copy-dialog.tsx';
import { AdminLocaleProvider, getAdminLocaleController } from '../shared/admin-i18n.js';
import { authenticatedJson } from '../shared/admin-request.ts';
import type { ConfigView } from '../shared/admin-view.ts';
import { createSelectedProductCopyPorts } from './selected-product-copy.ts';
import { createSelectedProductMedia } from './selected-product-media.ts';
import { selectedProductFromConfig, withoutGoneUploads } from './selected-product-view.ts';
import '../placement/placement-setup-copy-dialog.css';
import '../placement/placement-setup-copy-review.css';
import { sessionStore } from '../shared/browser-storage';

const productId = (value: unknown): value is string =>
  typeof value === 'string' && /^gid:\/\/shopify\/Product\/[1-9][0-9]*$/.test(value);
/** Real host bridge for the selected Products actions. Demo bridges are installed only by their own host. */
export function installSelectedProductActions(canCopy: () => boolean = () => true): () => void {
  const storage = sessionStore();
  const mount = document.createElement('div');
  mount.dataset.selectedProductActions = 'true';
  document.body.append(mount);
  let open = false,
    disposed = false;
  const reportPreviewFailure = (reason: CustomerPreviewFailure) =>
    document.dispatchEvent(new CustomEvent('insignia:customer-preview-error', { detail: { reason } }));
  const copy = (event: Event) => {
    if (disposed || open || !canCopy() || !(event instanceof CustomEvent)) return;
    const value: unknown = event.detail;
    if (!value || typeof value !== 'object' || !('productId' in value) || !productId(value.productId)) return;
    const sourceId = value.productId;
    const origin = document.activeElement;
    open = true;
    const ports = createSelectedProductCopyPorts({ storage });
    render(
      <AdminLocaleProvider controller={getAdminLocaleController(document)}>
        <PlacementSetupCopyDialog
          ports={ports}
          sourceId={sourceId}
          onClose={() => {
            open = false;
            render(null, mount);
            if (origin instanceof HTMLElement && origin.isConnected) origin.focus();
          }}
          onComplete={() => document.dispatchEvent(new Event('insignia:product-setups-copied'))}
        />
      </AdminLocaleProvider>,
      mount,
    );
  };
  const preview = (event: Event) => {
    if (disposed || !(event instanceof CustomEvent)) return;
    const value: unknown = event.detail;
    if (!value || typeof value !== 'object' || !('productId' in value) || !productId(value.productId)) return;
    const id = value.productId;
    previewInStore({
      async read() {
        const result = await authenticatedJson<unknown>(`/api/admin/products/${id.split('/').at(-1)}/config`);
        if (!result || typeof result !== 'object' || !('product' in result) || !('config' in result))
          throw new Error('Product preview unavailable');
        const view = result as ConfigView;
        if (view.product.id !== id) throw new Error('Product preview identity changed');
        if (view.config) MerchantDraftSchema.parse(view.config.draft);
        return view;
      },
      async draft(view, page) {
        const product = selectedProductFromConfig(view);
        const published = view.config?.publishedSetup?.product;
        // The product's own page shows its photos itself.
        if (page && published && placementDraftEqual(product, published))
          return { product, live: true, photo: () => undefined };
        const media = createSelectedProductMedia(id, null);
        try {
          // A photo that is no longer stored is a missing one, as in the editor.
          const shown = media.display(withoutGoneUploads(product, await media.hydrate(product.images)).product);
          const files = new Map(shown.images.map(({ url }) => [url, media.photo(url)]));
          return {
            product: shown,
            live: false,
            photo: (url) => files.get(url),
          };
        } finally {
          media.dispose();
        }
      },
      t: getAdminLocaleController(document).getSnapshot().t,
      onError: reportPreviewFailure,
    });
  };
  document.addEventListener('insignia:copy-product-setup', copy);
  document.addEventListener('insignia:preview-product', preview);
  return () => {
    disposed = true;
    document.removeEventListener('insignia:copy-product-setup', copy);
    document.removeEventListener('insignia:preview-product', preview);
    render(null, mount);
    mount.remove();
  };
}
