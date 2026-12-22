/** Removing a product's setup: from the Products list and from the editor's "More actions". */
import { useRef, useState } from 'preact/hooks';
import Dialog from '../methods/method-dialog.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { authenticatedJson, isShopifyBusy } from '../shared/admin-request.js';
import { productConfigHref } from '../shared/products-return-path.js';

/** Resolves false when customization is live or still being published: nothing was removed then. */
async function removeSetup(productNumber: string): Promise<boolean> {
  try {
    await authenticatedJson(
      `/api/admin/products/${productNumber}/config`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ action: 'remove' }),
      },
      true,
    );
    return true;
  } catch (error) {
    if (!isShopifyBusy(error) && error && typeof error === 'object' && 'status' in error && error.status === 409)
      return false;
    throw error;
  }
}

export default function RemoveSetupDialog({
  productNumber,
  productName,
  live = false,
  linkToProduct = false,
  holdsFree,
  onClose,
  onRemoved,
}: {
  productNumber: string;
  productName: string;
  /** Already known to be live, so customization is taken off first. */
  live?: boolean;
  /** Offers the product's own page, where customization is taken off. */
  linkToProduct?: boolean;
  /** This is the Free plan's chosen product, and removing its setup doesn't change that. */
  holdsFree: boolean;
  onClose(): void;
  onRemoved(): void;
}) {
  const { t } = useAdminLocale();
  const [status, setStatus] = useState<'asking' | 'removing' | 'failed' | 'busy' | 'live'>(live ? 'live' : 'asking');
  const sending = useRef(false);
  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setStatus('removing');
    try {
      if (await removeSetup(productNumber)) return onRemoved();
      setStatus('live');
    } catch (error) {
      setStatus(isShopifyBusy(error) ? 'busy' : 'failed');
    }
    sending.current = false;
  }
  return (
    <Dialog
      heading={t('products:removeSetup.heading', { productName })}
      onClose={onClose}
      actions={
        status !== 'live' ? (
          <s-button
            slot="primary-action"
            variant="primary"
            tone="critical"
            loading={status === 'removing'}
            disabled={status === 'removing'}
            onClick={() => void confirm()}
          >
            {t('products:removeSetup.action')}
          </s-button>
        ) : linkToProduct ? (
          <s-button slot="primary-action" variant="primary" href={productConfigHref(productNumber)}>
            {t('products:removeSetup.openProduct')}
          </s-button>
        ) : null
      }
    >
      {status === 'live' ? (
        <s-paragraph>{t('products:removeSetup.live')}</s-paragraph>
      ) : (
        <s-stack gap="base">
          {status === 'failed' && <s-banner tone="critical">{t('products:removeSetup.failed')}</s-banner>}
          {status === 'busy' && <s-banner tone="warning">{t('admin-shell:errors.shopifyBusy')}</s-banner>}
          <s-paragraph>{t('products:removeSetup.effect')}</s-paragraph>
          <s-paragraph>{t('products:removeSetup.orders')}</s-paragraph>
          {holdsFree && <s-paragraph>{t('editor:placementWorkflowPreview.takeOff.freeProduct')}</s-paragraph>}
        </s-stack>
      )}
    </Dialog>
  );
}
