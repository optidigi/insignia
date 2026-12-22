import { useAdminLocale } from '../shared/admin-i18n.js';
import type { ArtworkStatus } from '../shared/artwork-status';

/** One order artwork status, shared by the Orders list and the order detail. */
export default function ArtworkStatusBadge({ status }: { status: ArtworkStatus }) {
  const { t } = useAdminLocale();
  if (status === 'unavailable') return <s-badge>{t('orders:artwork.unavailable')}</s-badge>;
  if (status === 'checking') return <s-badge>{t('orders:artwork.checking')}</s-badge>;
  return status === 'needed' ? (
    <s-badge icon="incomplete" tone="caution">
      {t('orders:artwork.needed')}
    </s-badge>
  ) : (
    <s-badge icon="enabled" tone="neutral">
      {t('orders:artwork.complete')}
    </s-badge>
  );
}
