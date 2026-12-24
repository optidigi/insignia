/** The question before customization is taken off a published product. */
import Dialog from '../methods/method-dialog.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';

export default function TakeOffCustomizationDialog({
  holdsPlace,
  onClose,
  onConfirm,
}: {
  /** The product has a place in a limited plan, and taking customization off doesn't change that. */
  holdsPlace: boolean;
  onClose(): void;
  onConfirm(): void;
}) {
  const { t } = useAdminLocale();
  return (
    <Dialog
      heading={t('editor:placementWorkflowPreview.takeOff.heading')}
      onClose={onClose}
      actions={
        <s-button slot="primary-action" variant="primary" tone="critical" onClick={onConfirm}>
          {t('editor:placementWorkflowPreview.takeOff.action')}
        </s-button>
      }
    >
      <s-stack gap="base">
        <s-paragraph>
          {t('editor:placementWorkflowPreview.takeOff.effect')}{' '}
          {t('editor:placementWorkflowPreview.unavailableMeanwhile')}
        </s-paragraph>
        <s-paragraph>{t('editor:placementWorkflowPreview.takeOff.setupKept')}</s-paragraph>
        <s-paragraph>{t('editor:placementWorkflowPreview.takeOff.carts')}</s-paragraph>
        {holdsPlace && <s-paragraph>{t('products:planProducts.keeps')}</s-paragraph>}
      </s-stack>
    </Dialog>
  );
}
