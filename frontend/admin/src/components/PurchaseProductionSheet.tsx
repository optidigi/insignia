import { type PurchaseView, PurchaseViewSchema } from '@insignia/contracts';
import { adminMessage } from '@insignia/ui-localization/admin';
import { formatExactCount } from '@insignia/ui-localization/core';
import { useId, useState } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { authenticatedJson } from '../shared/admin-request';
import { usePreparedExport } from '../shared/prepared-export-state';
import {
  assertProductionSheetAvailable,
  ProductionSheetError,
  productionOrderMessage,
  productionOrderName,
  productionSheetChanged,
  productionSheetIdentity,
  productionSheetOrderPath,
} from '../shared/production-sheet';
import type { ProductionSheetResult } from '../shared/production-sheet-render';
import { designsToMake, quantitiesOutdated, remainingTotal } from '../shared/purchase-remaining.ts';
import { reportUsage } from '../shared/usage';
import AdminSkeleton from './AdminSkeleton';
import ProductionSheetPreview from './ProductionSheetPreview';

export default function PurchaseProductionSheet({
  purchase,
  disabled,
  deny,
  triggerSlot,
}: {
  purchase: PurchaseView;
  disabled: boolean;
  deny(error: unknown): void;
  triggerSlot?: 'secondary-actions' | 'primary-action';
}) {
  const id = useId();
  const localization = useAdminLocale();
  const [open, setOpen] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const expired = adminMessage('exports:productionSheet.errors.artworkExpiredRetry');
  const {
    result: sheet,
    busy,
    progress: phase,
    message,
    clear,
    prepare: prepareExport,
    download: downloadExport,
  } = usePreparedExport<ProductionSheetResult & { source: PurchaseView }>({
    identity: productionSheetIdentity(purchase),
    orderChanged: () => (open ? adminMessage('exports:productionSheet.errors.orderChanged') : undefined),
    expired,
    describeError: (error) => (error instanceof ProductionSheetError ? error.displayMessage : undefined),
    deny,
  });
  function assertLive(prepared: ProductionSheetResult) {
    if (Date.now() >= prepared.expiresAt) throw new ProductionSheetError('artworkExpiredRetry', expired);
  }
  function prepare() {
    return prepareExport(
      adminMessage('exports:productionSheet.progress.readingOrder'),
      adminMessage('exports:productionSheet.errors.prepareFailed'),
      async ({ signal, report }) => {
        setPageIndex(0);
        const fresh = PurchaseViewSchema.parse(
          await authenticatedJson(productionSheetOrderPath(purchase.purchaseId), { signal }),
        );
        assertProductionSheetAvailable(fresh);
        const { renderProductionSheet } = await import('../shared/production-sheet-render');
        const result = await renderProductionSheet(
          fresh,
          signal,
          (progress) => report(progress.label),
          undefined,
          localization,
        );
        return { ...result, source: fresh };
      },
      assertLive,
    );
  }
  function download() {
    return downloadExport(
      adminMessage('exports:productionSheet.progress.checkingOrder'),
      adminMessage('exports:productionSheet.errors.downloadUnavailable'),
      async (prepared, { signal, isCurrent, report }) => {
        const { source } = prepared;
        const fresh = PurchaseViewSchema.parse(
          await authenticatedJson(productionSheetOrderPath(purchase.purchaseId), { signal }),
        );
        assertProductionSheetAvailable(fresh);
        if (productionSheetChanged(source, fresh))
          throw new ProductionSheetError('orderChanged', adminMessage('exports:productionSheet.errors.orderChanged'));
        assertLive(prepared);
        report(adminMessage('exports:productionSheet.progress.preparingPdf'));
        const { productionSheetPdf } = await import('../shared/production-sheet-render');
        const bytes = await productionSheetPdf(prepared, productionOrderName(source), signal);
        if (!isCurrent()) return;
        assertLive(prepared);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        const name =
          productionOrderName(source)
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(0, 70) || source.purchaseId;
        anchor.download = `${localization.t('exports:productionSheet.fileName')}-${name}.pdf`;
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        reportUsage('production_sheet_downloaded', { orders: 1, omitted: 0 });
      },
    );
  }
  const source = sheet?.source ?? purchase;
  const sheetVariants = source.groups.flatMap((group) => group.variants);
  const formattedQuantity = formatExactCount(remainingTotal(sheetVariants), localization.formatLocale);
  const itemSummary =
    formattedQuantity.kind === 'plural'
      ? localization.t('common:counts.items', { count: formattedQuantity.count })
      : localization.t('common:counts.exactTotal', { formattedCount: formattedQuantity.formatted });
  const orderContext = localization.message(productionOrderMessage(source));
  return (
    <>
      <s-button
        slot={triggerSlot}
        variant={triggerSlot === 'primary-action' ? 'primary' : 'secondary'}
        icon="print"
        commandFor={id}
        command="--show"
        disabled={disabled}
      >
        {localization.t('exports:productionSheet.action')}
      </s-button>
      <s-modal
        id={id}
        heading={localization.t('exports:productionSheet.heading')}
        size="large"
        onShow={() => {
          setOpen(true);
          void prepare();
        }}
        onHide={() => {
          setOpen(false);
          clear();
        }}
      >
        <div class="production-sheet-dialog-layout admin-record-id">
          <aside class="production-sheet-details" aria-label={localization.t('exports:productionSheet.detailsLabel')}>
            <div class="production-sheet-order-heading">
              <s-heading fontSize="large">{orderContext}</s-heading>
            </div>
            <dl class="production-sheet-facts">
              {!quantitiesOutdated(source) && (
                <div>
                  <dt>{localization.t('exports:productionSheet.itemsLabel')}</dt>
                  <dd>
                    <s-text>{itemSummary}</s-text>
                  </dd>
                </div>
              )}
              <div>
                <dt>{localization.t('exports:productionSheet.designsLabel')}</dt>
                <dd>
                  <s-text>
                    {new Intl.NumberFormat(localization.formatLocale).format(designsToMake(source.groups).length)}
                  </s-text>
                </dd>
              </div>
              <div>
                <dt>{localization.t('exports:productionSheet.formatLabel')}</dt>
                <dd>
                  <s-text>{localization.t('exports:productionSheet.formatA4Pdf')}</s-text>
                </dd>
              </div>
            </dl>
            {sheet?.warnings.length ? (
              <div class="production-sheet-status">
                {sheet.warnings.some((warning) => warning.code === 'testOrder') && (
                  <>
                    <s-badge>{localization.t('exports:productionSheet.testOrderBadge')}</s-badge>
                    <s-text color="subdued">{localization.t('exports:productionSheet.testOnly')}</s-text>
                  </>
                )}
                {sheet.warnings
                  .filter((warning) => warning.code !== 'testOrder')
                  .map((warning) => (
                    <div class="production-sheet-warning" key={warning.code}>
                      <s-banner tone={warning.tone === 'caution' ? 'warning' : 'auto'}>
                        {localization.message(warning.message)}
                      </s-banner>
                    </div>
                  ))}
              </div>
            ) : null}
            <s-paragraph color="subdued">
              {localization.t('exports:productionSheet.originalArtworkGuidance')}
            </s-paragraph>
          </aside>
          <div class="production-sheet-document">
            {busy && phase && (
              <div role="status">
                <s-text color="subdued">{localization.message(phase)}</s-text>
              </div>
            )}
            {busy && !sheet && (
              <AdminSkeleton variant="preview" rows={1} label={localization.t('exports:productionSheet.preparing')} />
            )}
            {message && (
              <s-banner tone="critical">
                <div role="status">{localization.message(message)}</div>
              </s-banner>
            )}
            {sheet && <ProductionSheetPreview pages={sheet.pages} pageIndex={pageIndex} onPageChange={setPageIndex} />}
          </div>
        </div>
        {message && !sheet && !busy && (
          <s-button slot="primary-action" variant="primary" disabled={disabled} onClick={() => void prepare()}>
            {localization.t('exports:productionSheet.tryAgain')}
          </s-button>
        )}
        {sheet && (
          <s-button
            slot="primary-action"
            variant="primary"
            loading={busy}
            disabled={busy}
            icon="download"
            onClick={() => void download()}
          >
            {localization.t('exports:productionSheet.downloadPdf')}
          </s-button>
        )}
        <s-button slot="secondary-actions" commandFor={id} command="--hide">
          {localization.t('exports:productionSheet.close')}
        </s-button>
      </s-modal>
    </>
  );
}
