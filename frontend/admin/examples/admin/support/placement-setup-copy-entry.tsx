/** Local preview bridge. Kept out of the deployed Products bundle. */
import { render } from 'preact';
import PlacementSetupCopyDialog from '../../../src/placement/placement-setup-copy-dialog.tsx';
import { AdminLocaleProvider, getAdminLocaleController } from '../../../src/shared/admin-i18n.js';
import { createDemoPlacementSetupCopyPorts } from './placement-setup-copy-demo.mts';

const root = document.createElement('div');
root.id = 'placement-setup-copy-preview';
document.body.append(root);
let open = false;
document.addEventListener('insignia:copy-product-setup', (event) => {
  if (open || !(event instanceof CustomEvent)) return;
  const detail: unknown = event.detail;
  if (!detail || typeof detail !== 'object' || !('productId' in detail)) return;
  const sourceId = detail.productId;
  if (typeof sourceId !== 'string' || !/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/.test(sourceId)) return;
  const origin = document.activeElement;
  open = true;
  render(
    <AdminLocaleProvider controller={getAdminLocaleController(document)}>
      <PlacementSetupCopyDialog
        ports={createDemoPlacementSetupCopyPorts()}
        sourceId={sourceId}
        onClose={() => {
          open = false;
          render(null, root);
          if (!origin?.isConnected)
            requestAnimationFrame(() =>
              document.querySelector<HTMLElement>('.admin-index-toolbar input[type="search"]')?.focus(),
            );
        }}
        onComplete={() => document.dispatchEvent(new Event('insignia:product-setups-copied'))}
      />
    </AdminLocaleProvider>,
    root,
  );
});

// The demo has no store.
document.addEventListener('insignia:preview-product', () =>
  document.dispatchEvent(new CustomEvent('insignia:customer-preview-error', { detail: { reason: 'no-store-page' } })),
);
