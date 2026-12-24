import { useAdminLocale } from '../shared/admin-i18n.js';
import { paymentStatusLabel } from '../shared/payment-status-label.ts';

/** Shopify's payment status, with the word and badge of Shopify's own order list. */
export default function PaymentStatusBadge({ status }: { status: string }) {
  const label = paymentStatusLabel(status, useAdminLocale().t);
  switch (status) {
    case 'PAID':
    case 'REFUNDED':
    case 'VOIDED':
      return <s-badge icon="enabled">{label}</s-badge>;
    case 'PARTIALLY_REFUNDED':
      return <s-badge icon="in-progress">{label}</s-badge>;
    case 'PARTIALLY_PAID':
      return (
        <s-badge icon="in-progress" tone="warning">
          {label}
        </s-badge>
      );
    default:
      return (
        <s-badge icon="incomplete" tone={status === 'PENDING' ? 'caution' : 'neutral'}>
          {label}
        </s-badge>
      );
  }
}
