import type { PurchaseView } from '@insignia/contracts';
import { adminMessage } from '@insignia/ui-localization/admin';
import { formatExactCount } from '@insignia/ui-localization/core';
import { useId, useState } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { orderDetailHref } from '../shared/orders-return-path';
import { usePreparedExport } from '../shared/prepared-export-state';
import { ProductionSheetError } from '../shared/production-sheet';
import type { ProductionBatch } from '../shared/production-sheet-batch';
import { reportUsage } from '../shared/usage';
import AdminActionChip from './AdminActionChip';
import ProductionSheetPreview from './ProductionSheetPreview';

export default function BatchProductionSheets({
  purchases,
  disabled,
  deny,
  compact = false,
  describedBy,
}: {
  purchases: PurchaseView[];
  disabled: boolean;
  deny(error: unknown): void;
  compact?: boolean;
  describedBy?: string;
}) {
  const id = useId();
  const localization = useAdminLocale();
  const { t: translateUi } = localization;
  const [pageIndex, setPageIndex] = useState(0);
  const {
    result: batch,
    busy,
    progress: phase,
    message,
    clear,
    prepare: prepareExport,
    download: downloadExport,
  } = usePreparedExport<ProductionBatch>({
    identity: purchases.map((purchase) => purchase.purchaseId).join(','),
    expired: adminMessage('exports:batch.errors.artworkExpired'),
    describeError: (error) => (error instanceof ProductionSheetError ? error.displayMessage : undefined),
    deny,
  });
  function prepare() {
    return prepareExport(
      adminMessage('exports:batch.preparing'),
      adminMessage('exports:batch.errors.prepareFailed'),
      async ({ signal, report }) => {
        setPageIndex(0);
        const { prepareProductionBatch } = await import('../shared/production-sheet-batch');
        signal.throwIfAborted();
        return prepareProductionBatch(
          purchases,
          signal,
          (count, _total, label) => report(label ?? adminMessage('exports:batch.checkingOrders'), count),
          localization,
        );
      },
    );
  }
  function download() {
    return downloadExport(
      adminMessage('exports:batch.checkingOrders'),
      adminMessage('exports:batch.errors.downloadUnavailable'),
      async (prepared, { signal, isCurrent }) => {
        const { productionBatchPdf } = await import('../shared/production-sheet-batch');
        const bytes = await productionBatchPdf(prepared, signal);
        if (!isCurrent()) return;
        const count = prepared.entries.filter((entry) => entry.status === 'ready').length;
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${localization.t('exports:batch.fileName', { formattedCount: String(count) })}.pdf`;
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        reportUsage('production_sheet_downloaded', { orders: count, omitted: prepared.entries.length - count });
      },
    );
  }
  const ready = batch?.entries.filter((entry) => entry.status === 'ready') ?? [];
  const held = ready.filter((entry) => entry.sheet.hold);
  const failed = batch?.entries.filter((entry) => entry.status === 'error') ?? [];
  const pluralParams = (value: number) => {
    const count = formatExactCount(BigInt(value), localization.formatLocale);
    if (count.kind !== 'plural') throw new RangeError('Batch counts remain within safe integer range');
    return { count: count.count, formattedCount: count.formatted };
  };
  const notIncludedSummary = localization.t('exports:batch.notIncluded', pluralParams(failed.length));
  const worksheetSummary = localization.t('exports:batch.worksheetCount', pluralParams(ready.length));
  const heldSummary = localization.t('exports:batch.holdCount', pluralParams(held.length));
  const downloadSummary = localization.t('exports:batch.downloadSelected', {
    formattedReadyCount: new Intl.NumberFormat(localization.formatLocale).format(ready.length),
    formattedTotalCount: new Intl.NumberFormat(localization.formatLocale).format(purchases.length),
  });
  const pages = ready.flatMap((entry) =>
    entry.sheet.pages.map((page) => ({
      ...page,
      selectorLabel: localization.t('exports:batch.pageLabel', {
        orderName: localization.message(entry.label),
        pageName: page.label,
      }),
    })),
  );
  const pageSummary = localization.t('exports:batch.pageCount', pluralParams(pages.length));
  return (
    <>
      {compact ? (
        <AdminActionChip
          accessibilityLabel={translateUi('exports:batchProductionSheets.productionSheets')}
          commandFor={id}
          command="--show"
          disabled={disabled}
          describedBy={describedBy}
        >
          {translateUi('exports:batchProductionSheets.productionSheets')}
        </AdminActionChip>
      ) : (
        <s-button icon="print" commandFor={id} command="--show" disabled={disabled} aria-describedby={describedBy}>
          {translateUi('exports:batchProductionSheets.productionSheets')}
        </s-button>
      )}
      <s-modal
        id={id}
        heading={translateUi('exports:batchProductionSheets.productionSheets')}
        size="large"
        onShow={() => void prepare()}
        onHide={() => {
          clear();
        }}
      >
        <div class="admin-record-id">
          <s-stack gap="base">
            <s-paragraph>
              {translateUi(
                'exports:batchProductionSheets.reviewTheWorksheetsThenDownloadOnePDFUseOriginalArtworkFilesForProduction',
              )}
            </s-paragraph>
            {busy && !batch && (
              <div role="status">
                <s-stack direction="inline" gap="small" alignItems="center">
                  <s-spinner
                    accessibilityLabel={translateUi('exports:batchProductionSheets.preparingProductionSheets')}
                  />
                  <s-text>{localization.message(phase ?? adminMessage('exports:batch.preparing'))}</s-text>
                </s-stack>
              </div>
            )}
            {busy && batch && (
              <div role="status">
                <s-text>{translateUi('exports:batchProductionSheets.checkingOrdersBeforeDownload')}</s-text>
              </div>
            )}
            {message && (
              <s-banner tone="critical">
                <div role="status">{localization.message(message)}</div>
              </s-banner>
            )}
            {failed.length > 0 && <s-banner tone="warning">{notIncludedSummary}</s-banner>}
            {batch && (
              <s-stack direction="inline" gap="small" alignItems="center">
                <s-text type="strong">
                  {localization.t('exports:batch.preparedSummary', {
                    worksheetSummary,
                    pageSummary,
                  })}
                </s-text>
                {held.length > 0 && (
                  <s-badge tone="caution" icon="incomplete">
                    {heldSummary}
                  </s-badge>
                )}
              </s-stack>
            )}
            {batch && (
              <s-query-container>
                <s-grid
                  gridTemplateColumns={
                    pages.length
                      ? "@container (inline-size > 760px) 'minmax(0, 1.15fr) minmax(0, 0.85fr)', '1fr'"
                      : '1fr'
                  }
                  gap="base"
                  alignItems="start"
                >
                  {pages.length > 0 && (
                    <s-section heading={translateUi('exports:batchProductionSheets.pDFPreview')}>
                      <ProductionSheetPreview pages={pages} pageIndex={pageIndex} onPageChange={setPageIndex} />
                    </s-section>
                  )}
                  <s-stack gap="base">
                    <s-section
                      heading={translateUi(failed.length ? 'exports:batch.inThisPdf' : 'exports:batch.ordersInThisPdf')}
                    >
                      <s-stack gap="small">
                        {ready.map((entry) => (
                          <div class="production-sheet-order-summary" key={entry.purchaseId}>
                            <s-grid gridTemplateColumns="minmax(0, 1fr) auto" alignItems="center" gap="small">
                              <s-link
                                href={orderDetailHref(entry.purchaseId)}
                                interestFor={`${id}-${entry.purchaseId}`}
                              >
                                <div class="order-record-name">{localization.message(entry.label)}</div>
                              </s-link>
                              <s-text color="subdued">
                                {localization.t('exports:batch.pageCount', pluralParams(entry.sheet.pages.length))}
                              </s-text>
                            </s-grid>
                            <s-tooltip id={`${id}-${entry.purchaseId}`}>{localization.message(entry.label)}</s-tooltip>
                            {(entry.sheet.hold ||
                              entry.sheet.warnings.some((warning) => warning.code === 'testOrder')) && (
                              <s-stack direction="inline" gap="small-200">
                                {entry.sheet.hold && (
                                  <s-badge tone="caution" icon="incomplete">
                                    {translateUi('exports:batchProductionSheets.onHold')}
                                  </s-badge>
                                )}
                                {entry.sheet.warnings.some((warning) => warning.code === 'testOrder') && (
                                  <s-badge>{translateUi('exports:batchProductionSheets.test')}</s-badge>
                                )}
                              </s-stack>
                            )}
                            {entry.sheet.warnings
                              .filter((warning) => warning.code !== 'testOrder')
                              .map((warning) => (
                                <s-text key={warning.code} tone="caution">
                                  {localization.message(warning.message)}
                                </s-text>
                              ))}
                          </div>
                        ))}
                      </s-stack>
                    </s-section>
                    {failed.length > 0 && (
                      <s-section heading={translateUi('exports:batchProductionSheets.notIncluded')}>
                        <s-stack gap="small">
                          {failed.map((entry) => (
                            <div class="production-sheet-order-summary" key={entry.purchaseId}>
                              <s-link
                                href={orderDetailHref(entry.purchaseId)}
                                interestFor={`${id}-${entry.purchaseId}`}
                              >
                                <div class="order-record-name">{localization.message(entry.label)}</div>
                              </s-link>
                              <s-tooltip id={`${id}-${entry.purchaseId}`}>
                                {localization.message(entry.label)}
                              </s-tooltip>
                              <s-text tone="critical">{localization.message(entry.message)}</s-text>
                            </div>
                          ))}
                        </s-stack>
                      </s-section>
                    )}
                  </s-stack>
                </s-grid>
              </s-query-container>
            )}
            {!busy && !batch && message && (
              <s-button onClick={() => void prepare()}>
                {translateUi('exports:batchProductionSheets.tryAgain')}
              </s-button>
            )}
            {!busy && batch && failed.length > 0 && (
              <s-button onClick={() => void prepare()}>
                {translateUi('exports:batchProductionSheets.prepareAllSelectedOrdersAgain')}
              </s-button>
            )}
          </s-stack>
        </div>
        {ready.length > 0 && (
          <s-button
            slot="primary-action"
            variant="primary"
            icon="download"
            loading={busy}
            disabled={busy}
            onClick={() => void download()}
          >
            {failed.length ? downloadSummary : translateUi('exports:batch.downloadPdf')}
          </s-button>
        )}
        <s-button slot="secondary-actions" commandFor={id} command="--hide">
          {translateUi('exports:batchProductionSheets.close')}
        </s-button>
      </s-modal>
    </>
  );
}
