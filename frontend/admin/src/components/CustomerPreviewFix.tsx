import type { CustomerPreviewFailure } from '../placement/placement-customer-preview.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';

/** Where to solve what stopped "Preview in store", when that is on another page. */
export default function CustomerPreviewFix({ reason }: { reason: CustomerPreviewFailure }) {
  const { t } = useAdminLocale();
  if (reason !== 'theme-off') return null;
  return (
    <>
      {' '}
      <s-link href="/admin/settings/storefront">{t('editor:placementWorkflowPreview.storefrontSetup')}</s-link>
    </>
  );
}
