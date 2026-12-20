import { useEffect, useRef, useState } from 'preact/hooks';
import AdminDisclosure from '../../../../frontend/admin/src/components/AdminDisclosure';
import { useAdminLocale, withAdminLocale } from '../../../../frontend/admin/src/shared/admin-i18n';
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
  const [refreshed, setRefreshed] = useState(false);
  const opening = useRef<HTMLElementTagNameMap['s-button'] | null>(null);
  const openedRequest = useRef<HTMLElement>(null);
  // The buttons stay enabled: Polaris drops the keyboard from a disabled or loading one, and repeats end here.
  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(false);
    setRefreshed(false);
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
  const refresh = (after = '') =>
    void run(async () => {
      setManifest(null);
      setDesignExports([]);
      setRequests(
        (await authenticatedJson<{ items: RequestView[] }>(`/api/purchases/v1/privacy${after && `?after=${after}`}`))
          .items,
      );
      setRefreshed(!after);
    });
  useEffect(() => {
    if (!manifest) return;
    // Go on to the opened request below the list, unless the merchant moved on while it loaded. The loading table has
    // usually taken the focus from the pressed button by now, and Polaris needs a frame to draw the section. The
    // request itself takes the focus and not its first button: another press of Enter would download customer data.
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (focused === document.body || focused === opening.current) openedRequest.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [manifest]);
  return (
    <s-page inlineSize="base" heading={t('settings:privacyRequests.title')}>
      <s-link slot="breadcrumb-actions" href="/admin/settings">
        {t('admin-shell:navigation.settings')}
      </s-link>
      <s-button onClick={() => refresh()}>{t('settings:privacyRequests.refresh')}</s-button>
      <s-text accessibilityVisibility="exclusive">
        {/* On its own element: Orca misses the message in Firefox when aria-live is on the Polaris one. */}
        <div aria-live="polite" aria-atomic="true">
          {refreshed && t(requests.length ? 'settings:privacyRequests.refreshed' : 'settings:privacyRequests.empty')}
        </div>
      </s-text>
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
                        onClick={(event) => {
                          opening.current = event.currentTarget;
                          void run(async () => {
                            setDesignExports([]);
                            setManifest(await authenticatedJson(`/api/purchases/v1/privacy/${request.inboxId}`));
                          });
                        }}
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
            <s-button onClick={() => refresh(requests[requests.length - 1]?.inboxId)}>
              {t('settings:privacyRequests.next')}
            </s-button>
          )}
        </s-stack>
      </s-section>
      {manifest && (
        <s-section heading={t('settings:privacyRequests.requestName', { requestId: manifest.requestId })}>
          <section
            ref={openedRequest}
            aria-label={t('settings:privacyRequests.requestName', { requestId: manifest.requestId })}
            tabIndex={-1}
          >
            <s-stack gap="base">
              <s-button onClick={() => download(manifest, `insignia-request-${manifest.requestId}.json`)}>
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
          </section>
        </s-section>
      )}
    </s-page>
  );
}

export default withAdminLocale(MerchantPrivacy);
