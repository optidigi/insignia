import { useEffect, useState } from 'preact/hooks';
import { useAdminLocale, withAdminLocale } from '../../../../frontend/admin/src/shared/admin-i18n';
import AdminDisclosure from '../components/AdminDisclosure';
import AdminSkeleton from '../components/AdminSkeleton';
import { useAdminPageReady } from '../shared/admin-page-ready';
import { authenticatedJson } from '../shared/admin-request.js';

type RequestView = {
  inboxId: string;
  requestId: string;
  receivedAt: string;
  fulfillBy: string;
  requestedOrderCount: number;
};
type Manifest = RequestView & { orders: { orderId: string; purchaseId: string | null }[] };
function download(value: unknown, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function MerchantPrivacy() {
  const { t, formatLocale } = useAdminLocale();
  const [requests, setRequests] = useState<RequestView[]>([]);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [designExports, setDesignExports] = useState<{ purchaseId: string; setId: string }[]>([]);
  const [loaded, setLoaded] = useState(false);
  useAdminPageReady(loaded);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [denied, setDenied] = useState(false);
  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await operation();
      setDenied(false);
    } catch (error) {
      if ([401, 403].includes((error as { status?: number }).status ?? 0)) {
        setRequests([]);
        setManifest(null);
        setDesignExports([]);
        setDenied(true);
      }
      setError(true);
    } finally {
      setLoaded(true);
      setBusy(false);
    }
  }
  useEffect(() => {
    void run(async () =>
      setRequests((await authenticatedJson<{ items: RequestView[] }>('/api/purchases/v1/privacy')).items),
    );
  }, []);
  return (
    <s-page inlineSize="base" heading={t('settings:privacyRequests.title')}>
      <s-link slot="breadcrumb-actions" href="/admin/settings">
        {t('admin-shell:navigation.settings')}
      </s-link>
      <s-button
        disabled={busy}
        onClick={() =>
          void run(async () => {
            setManifest(null);
            setDesignExports([]);
            setRequests((await authenticatedJson<{ items: RequestView[] }>('/api/purchases/v1/privacy')).items);
          })
        }
      >
        {t('settings:privacyRequests.refresh')}
      </s-button>
      <s-section heading={t('settings:privacyRequests.heading')}>
        <s-stack gap="base">
          <s-paragraph>{t('settings:privacyRequests.instructions')}</s-paragraph>
          <s-paragraph>{t('settings:privacyRequests.retention')}</s-paragraph>
          {(!loaded || (busy && !requests.length)) && <AdminSkeleton label={t('settings:privacyRequests.loading')} />}
          {error && (
            <s-banner tone="critical" heading={t('settings:privacyRequests.unavailable')}>
              {denied ? t('settings:merchantBilling.reopenAccess') : t('settings:privacyRequests.loadFailed')}
            </s-banner>
          )}
          {loaded && !busy && !error && !requests.length && (
            <s-empty-state heading={t('settings:privacyRequests.emptyHeading')}>
              <s-paragraph slot="subheading">{t('settings:privacyRequests.empty')}</s-paragraph>
            </s-empty-state>
          )}
          {requests.length > 0 && (
            <s-table loading={busy}>
              <s-table-header-row>
                <s-table-header listSlot="primary">{t('settings:privacyRequests.request')}</s-table-header>
                <s-table-header listSlot="labeled">{t('settings:privacyRequests.due')}</s-table-header>
                <s-table-header listSlot="secondary" format="numeric">
                  {t('settings:privacyRequests.requestedOrders')}
                </s-table-header>
                <s-table-header listSlot="inline">{t('settings:privacyRequests.action')}</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {requests.map((request) => (
                  <s-table-row key={request.inboxId}>
                    <s-table-cell>
                      <s-text>{t('settings:privacyRequests.requestName', { requestId: request.requestId })}</s-text>
                    </s-table-cell>
                    <s-table-cell>
                      <s-text data-date-time={request.fulfillBy}>
                        {t('orders:artworkHistory.dateUtc', {
                          date: new Intl.DateTimeFormat(formatLocale, {
                            dateStyle: 'medium',
                            timeStyle: 'short',
                            timeZone: 'UTC',
                          }).format(new Date(request.fulfillBy)),
                        })}
                      </s-text>
                    </s-table-cell>
                    <s-table-cell>{request.requestedOrderCount}</s-table-cell>
                    <s-table-cell>
                      <s-button
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            setDesignExports([]);
                            setManifest(await authenticatedJson(`/api/purchases/v1/privacy/${request.inboxId}`));
                          })
                        }
                      >
                        {t('settings:privacyRequests.open')}
                      </s-button>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
          {requests.length === 100 && (
            <s-button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setManifest(null);
                  setDesignExports([]);
                  setRequests(
                    (
                      await authenticatedJson<{ items: RequestView[] }>(
                        `/api/purchases/v1/privacy?after=${requests[requests.length - 1]?.inboxId}`,
                      )
                    ).items,
                  );
                })
              }
            >
              {t('settings:privacyRequests.next')}
            </s-button>
          )}
        </s-stack>
      </s-section>
      {manifest && (
        <s-section heading={t('settings:privacyRequests.requestName', { requestId: manifest.requestId })}>
          <s-stack gap="base">
            <s-button disabled={busy} onClick={() => download(manifest, `insignia-request-${manifest.requestId}.json`)}>
              {t('settings:privacyRequests.downloadSummary')}
            </s-button>
            {!manifest.orders.length && <s-paragraph>{t('settings:privacyRequests.noOrders')}</s-paragraph>}
            {manifest.orders.map((order, index) => (
              <s-stack key={order.orderId} gap="base">
                <s-divider />
                <s-heading>{t('settings:privacyRequests.orderName', { number: String(index + 1) })}</s-heading>
                {order.purchaseId ? (
                  <>
                    <s-button
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const value = await authenticatedJson<{
                            designs: { setId: string; hasRetainedPayload: boolean }[];
                          }>(`/api/purchases/v1/privacy/${manifest.inboxId}/orders/${order.purchaseId}`);
                          download(value, `insignia-order-${order.purchaseId}.json`);
                          setDesignExports(
                            value.designs
                              .filter((d) => d.hasRetainedPayload)
                              .map((d) => ({ purchaseId: order.purchaseId as string, setId: d.setId })),
                          );
                        })
                      }
                    >
                      {t('settings:privacyRequests.downloadOrder')}
                    </s-button>
                    <s-link href={`/admin/orders/${order.purchaseId}`}>
                      {t('settings:privacyRequests.artworkLink')}
                    </s-link>
                  </>
                ) : (
                  <s-paragraph>{t('settings:privacyRequests.noPurchase')}</s-paragraph>
                )}
                <AdminDisclosure label={t('settings:privacyRequests.orderReference')}>
                  <s-paragraph>{order.orderId}</s-paragraph>
                </AdminDisclosure>
              </s-stack>
            ))}
            {designExports.map((design, index) => (
              <s-paragraph key={design.setId}>
                <s-button
                  disabled={busy}
                  onClick={() =>
                    void run(async () =>
                      download(
                        await authenticatedJson(
                          `/api/purchases/v1/privacy/${manifest.inboxId}/orders/${design.purchaseId}/sets/${design.setId}`,
                        ),
                        `insignia-design-${design.setId}.json`,
                      ),
                    )
                  }
                >
                  {t('settings:privacyRequests.downloadDesign', { number: String(index + 1) })}
                </s-button>
              </s-paragraph>
            ))}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export default withAdminLocale(MerchantPrivacy);
