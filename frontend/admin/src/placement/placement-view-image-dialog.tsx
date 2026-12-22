/** Choosing product images for new views, for an existing view or for one view's variant groups. */
import type { EditorProductImage } from '@insignia/contracts';
import Dialog from '../methods/method-dialog.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';
import ImagePicker from './placement-image-picker.tsx';
import { getProductImageUsage } from './placement-image-usage.mts';
import type { PlacementPhotoPickerEvent, PlacementPhotoPickerSession } from './placement-photo-assignment.mts';
import { getVariantPhotoGroups, type VariantPhotoGroup } from './placement-variant-photos.mts';
import type { EditorView, PlacementProduct } from './placement-workflow-model.mts';

/** The editor owns the session, its stale-session guards and the commit; this only shows it and reports choices. */
export default function PlacementViewImageDialog({
  picker,
  images,
  product,
  view,
  nextTarget,
  dispatch,
  upload,
  onUpload,
  onConfirm,
  onClose,
}: {
  picker: PlacementPhotoPickerSession;
  /** The product's images plus the ones uploaded in this session, without the ones removed in Shopify. */
  images: EditorProductImage[];
  product: PlacementProduct;
  view?: EditorView;
  /** The next variant group without an image, offered as "Use and next". */
  nextTarget?: VariantPhotoGroup;
  dispatch(event: PlacementPhotoPickerEvent): void;
  upload?(image: EditorProductImage): Promise<EditorProductImage>;
  onUpload(sessionId: string, pickerRevision: number, image: EditorProductImage): void;
  onConfirm(continueAdding: boolean): void;
  onClose(): void;
}) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const session = { sessionId: picker.sessionId, pickerRevision: picker.pickerRevision };
  const replacing = picker.intent === 'replace-view';
  const single = picker.intent !== 'add-views';
  // The view may still use a photo that can no longer be chosen; then nothing is selected yet.
  const selectedId = images.find((image) => image.id === picker.imageIds[0])?.id ?? '';
  const groupKeys = picker.intent === 'assign-variant-groups' ? picker.groupKeys : null;
  const targetGroups = getVariantPhotoGroups(product).filter((group) => groupKeys?.includes(group.key));
  const targetVariantCount = targetGroups.reduce((sum, group) => sum + group.variantIds.length, 0);
  return (
    <Dialog
      heading={
        groupKeys
          ? targetGroups.length === 1
            ? translateUi('editor:placementWorkflowPreview.chooseImageForViewAppearance', {
                viewName: view?.name || translateUi('editor:placementWorkflowPreview.viewNameFallback'),
                appearanceName: targetGroups[0]?.label ?? '',
              })
            : translateUi('editor:placementWorkflowPreview.chooseImageForView', {
                viewName: view?.name || translateUi('editor:placementWorkflowPreview.viewNameFallback'),
              })
          : replacing
            ? translateUi('editor:placementWorkflowPreview.changeViewImage')
            : translateUi('editor:placementWorkflowPreview.addViews')
      }
      padding={images.length ? 'none' : 'base'}
      size={images.length ? 'large' : 'base'}
      onClose={onClose}
      actions={
        <>
          {nextTarget && (
            <s-button
              slot="secondary-actions"
              variant="secondary"
              disabled={picker.processing || !picker.selectionReady}
              accessibilityLabel={translateUi('editor:placementWorkflowPreview.useImageAndChooseAppearanceImage', {
                viewName: view?.name || translateUi('editor:placementWorkflowPreview.viewNameFallback'),
                appearanceName: nextTarget.label,
              })}
              onClick={() => onConfirm(true)}
            >
              {translateUi('editor:placementWorkflowPreview.useAndNext')}
            </s-button>
          )}
          <s-button
            slot="primary-action"
            variant="primary"
            loading={picker.processing}
            disabled={
              picker.processing ||
              !picker.selectionReady ||
              (single
                ? !images.some(
                    (image) => image.id === selectedId && (groupKeys !== null || image.url !== view?.imageUrl),
                  )
                : !picker.imageIds.length)
            }
            onClick={() => onConfirm(false)}
          >
            {groupKeys
              ? groupKeys.length === 1
                ? translateUi('editor:placementWorkflowPreview.useImage')
                : translateUi('editor:placementWorkflowPreview.useForGroups', {
                    count: groupKeys.length,
                    formattedCount: new Intl.NumberFormat(formatLocale).format(groupKeys.length),
                  })
              : replacing
                ? translateUi('editor:placementWorkflowPreview.useImage')
                : picker.imageIds.length > 1
                  ? translateUi('editor:placementWorkflowPreview.addViewsCount', {
                      formattedCount: new Intl.NumberFormat(formatLocale).format(picker.imageIds.length),
                      count: picker.imageIds.length,
                    })
                  : translateUi('editor:placementWorkflowPreview.addView')}
          </s-button>
        </>
      }
    >
      <div class={images.length ? 'placement-image-dialog' : ''}>
        {groupKeys && (
          <div class="variant-image-target-summary" data-photo-target tabIndex={-1}>
            {picker.assignmentRefused && (
              <s-banner tone="warning">
                {translateUi('editor:placementWorkflowPreview.imageNotAssigned', {
                  appearanceName: new Intl.ListFormat(formatLocale, { style: 'long', type: 'conjunction' }).format(
                    targetGroups.map((group) => group.label),
                  ),
                })}
              </s-banner>
            )}
            {groupKeys.length <= 3 ? (
              <s-paragraph>
                {translateUi(
                  groupKeys.length > 1
                    ? 'editor:placementWorkflowPreview.sameImageForGroupList'
                    : 'editor:placementWorkflowPreview.imageForGroupList',
                  {
                    count: targetVariantCount,
                    groupNames: new Intl.ListFormat(formatLocale, { style: 'long', type: 'conjunction' }).format(
                      targetGroups.map((group) => group.label),
                    ),
                    formattedVariantCount: new Intl.NumberFormat(formatLocale).format(targetVariantCount),
                  },
                )}
              </s-paragraph>
            ) : (
              <details>
                <summary>
                  {translateUi('editor:placementWorkflowPreview.sameImageForGroupCount', {
                    count: groupKeys.length,
                    formattedCount: new Intl.NumberFormat(formatLocale).format(groupKeys.length),
                  })}
                </summary>
                <s-paragraph>
                  {new Intl.ListFormat(formatLocale, { style: 'long', type: 'conjunction' }).format(
                    targetGroups.map((group) => group.label),
                  )}
                </s-paragraph>
              </details>
            )}
          </div>
        )}
        <ImagePicker
          key={`${picker.sessionId}:${picker.pickerRevision}`}
          images={images}
          onBusyChange={(busy) => dispatch({ type: 'processing-changed', ...session, processing: busy })}
          onSelectionReadyChange={(ready, imageIds) =>
            dispatch({ type: 'selection-ready', ...session, imageIds, ready })
          }
          selection={
            single
              ? {
                  kind: 'single',
                  value: selectedId,
                  onChange: (id) => dispatch({ type: 'selection-changed', ...session, imageIds: id ? [id] : [] }),
                }
              : {
                  kind: 'multiple',
                  values: picker.imageIds,
                  onChange: (ids) => dispatch({ type: 'selection-changed', ...session, imageIds: ids }),
                }
          }
          usedBy={getProductImageUsage(product)}
          upload={upload}
          onUpload={(image) => onUpload(session.sessionId, session.pickerRevision, image)}
        />
      </div>
    </Dialog>
  );
}
