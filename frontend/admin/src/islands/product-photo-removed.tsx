/** The notice that a product photo the live setup shows was changed or removed in Shopify, and the way to a new one. */
import { useAdminLocale } from '../shared/admin-i18n.js';
import type { PlacementPublicationIssue } from './selected-product-publication.ts';

export default function ProductPhotoRemovedNotice({
  step,
  onChoose,
}: {
  /** Where the draft still uses such a photo; null once the merchant chose others. */
  step: PlacementPublicationIssue | null;
  onChoose(step: PlacementPublicationIssue): void;
}) {
  const { t } = useAdminLocale();
  return (
    <s-banner tone={step ? 'warning' : 'info'} data-product-photo-removed="">
      {t(
        !step
          ? 'editor:placementWorkflowPreview.productPhotoReplaced'
          : step.groupKey
            ? 'editor:placementWorkflowPreview.variantPhotoRemoved'
            : 'editor:placementWorkflowPreview.productPhotoRemoved',
      )}
      {step && (
        <s-button slot="secondary-actions" onClick={() => onChoose(step)}>
          {t('editor:placementWorkflowPreview.publicationActions.chooseImage')}
        </s-button>
      )}
    </s-banner>
  );
}
