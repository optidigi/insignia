import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';

/** Shopify's payment status in the merchant's words. */
export function paymentStatusLabel(status: string, t: AdminLocaleSnapshot['t']): string {
  switch (status) {
    case 'PAID':
      return t('orders:payment.paid');
    case 'REFUNDED':
      return t('orders:payment.refunded');
    case 'PARTIALLY_REFUNDED':
      return t('orders:payment.partiallyRefunded');
    case 'PARTIALLY_PAID':
      return t('orders:payment.partiallyPaid');
    case 'AUTHORIZED':
      return t('orders:payment.authorized');
    case 'VOIDED':
      return t('orders:payment.voided');
    case 'PENDING':
      return t('orders:payment.pending');
    case 'EXPIRED':
      return t('orders:payment.expired');
    default:
      return t('orders:payment.unknown');
  }
}
