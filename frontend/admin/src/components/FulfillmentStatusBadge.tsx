import type { OrderFulfillmentStatus } from '@insignia/contracts';
import { useAdminLocale } from '../shared/admin-i18n.js';

/** Shopify's shipping status, with the word and badge of Shopify's own order list. */
export default function FulfillmentStatusBadge({ status }: { status: OrderFulfillmentStatus }) {
  const { t } = useAdminLocale();
  const labels: Record<OrderFulfillmentStatus, string> = {
    FULFILLED: t('orders:fulfillment.fulfilled'),
    FULFILLMENT_NOT_REQUIRED: t('orders:fulfillment.notRequired'),
    IN_PROGRESS: t('orders:fulfillment.inProgress'),
    ON_HOLD: t('orders:fulfillment.onHold'),
    OPEN: t('orders:fulfillment.open'),
    PARTIALLY_FULFILLED: t('orders:fulfillment.partiallyFulfilled'),
    PENDING_FULFILLMENT: t('orders:fulfillment.pendingFulfillment'),
    REQUEST_DECLINED: t('orders:fulfillment.requestDeclined'),
    RESTOCKED: t('orders:fulfillment.restocked'),
    SCHEDULED: t('orders:fulfillment.scheduled'),
    UNFULFILLED: t('orders:fulfillment.unfulfilled'),
  };
  if (status === 'FULFILLED' || status === 'FULFILLMENT_NOT_REQUIRED' || status === 'RESTOCKED')
    return <s-badge icon="enabled">{labels[status]}</s-badge>;
  if (status === 'PARTIALLY_FULFILLED')
    return (
      <s-badge icon="in-progress" tone="warning">
        {labels[status]}
      </s-badge>
    );
  if (status === 'IN_PROGRESS')
    return (
      <s-badge icon="in-progress" tone="info">
        {labels[status]}
      </s-badge>
    );
  return (
    <s-badge icon="incomplete" tone={status === 'ON_HOLD' ? 'warning' : 'caution'}>
      {labels[status]}
    </s-badge>
  );
}
