import type { PlacementProduct } from '@insignia/contracts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { issueNames } from './selected-product-notices.ts';
import type { PlacementPublicationIssue } from './selected-product-publication.ts';

export default function ProductPhotoRemovedNotice({
  step,
  live,
  onChoose,
}: {
  step: PlacementPublicationIssue | undefined;
  live: boolean;
  onChoose(step: PlacementPublicationIssue): void;
}) {
  const { t } = useAdminLocale();
  return (
    <s-banner tone={step ? 'warning' : 'info'} data-product-photo-removed="">
      {t(
        !step
          ? 'editor:placementWorkflowPreview.productPhotoReplaced'
          : step.groupKey
            ? live
              ? 'editor:placementWorkflowPreview.variantPhotoRemoved'
              : 'editor:placementWorkflowPreview.draftVariantPhotoRemoved'
            : live
              ? 'editor:placementWorkflowPreview.productPhotoRemoved'
              : 'editor:placementWorkflowPreview.draftProductPhotoRemoved',
      )}
      {step && (
        <s-button slot="secondary-actions" onClick={() => onChoose(step)}>
          {t('editor:placementWorkflowPreview.publicationActions.chooseImage')}
        </s-button>
      )}
    </s-banner>
  );
}

export function UploadedPhotoGoneNotice({
  step,
  product,
  onChoose,
}: {
  step: PlacementPublicationIssue;
  product: PlacementProduct;
  onChoose(step: PlacementPublicationIssue): void;
}) {
  const { t } = useAdminLocale();
  const names = issueNames(step, product, t);
  return (
    <s-banner tone="warning" data-uploaded-photo-gone="">
      {step.groupKey
        ? t('editor:placementWorkflowPreview.uploadedVariantPhotoGone', names)
        : t('editor:placementWorkflowPreview.uploadedPhotoGone', { viewName: names.viewName })}
      <s-button slot="secondary-actions" onClick={() => onChoose(step)}>
        {t('editor:placementWorkflowPreview.publicationActions.chooseImage')}
      </s-button>
    </s-banner>
  );
}
