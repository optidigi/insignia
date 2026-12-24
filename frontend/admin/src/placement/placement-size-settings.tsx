/** The sizes customers can choose at one placement. */
import { centimetres } from '@insignia/visualizer/fit';
import { DecimalField } from '../components/DecimalField.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { parseDecimalNumber } from '../shared/decimal-input.mts';
import { defaultNewSizeScale, type EditorPlacement, nextItemName } from './placement-workflow-model.mts';

export default function PlacementSizeSettings({
  sizes,
  areaMm,
  previewedSizeId,
  previewDisabled,
  fieldError,
  onChange,
  onPreview,
}: {
  sizes: EditorPlacement['sizes'];
  /** The real size at these percentages of the area. Absent unless the view's own photo is measured. */
  areaMm?: (widthPercent: number, heightPercent: number) => { width: number; height: number } | null;
  previewedSizeId?: string;
  previewDisabled: boolean;
  fieldError(path: string): string | undefined;
  onChange(sizes: EditorPlacement['sizes']): void;
  onPreview(sizeId: string): void;
}) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const realSize = (size: EditorPlacement['sizes'][number]) => {
    const width = parseDecimalNumber(size.widthPercent);
    const height = parseDecimalNumber(size.heightPercent ?? size.widthPercent);
    const area = width && height && areaMm?.(width, height);
    const text = area && centimetres(area, formatLocale);
    return text ? translateUi('editor:placementWorkflowPreview.realSize', { size: text }) : '';
  };
  return (
    <section class="placement-property-section">
      <div class="placement-section-label">
        <s-heading>{translateUi('editor:placementWorkflowPreview.decorationSizes')}</s-heading>
      </div>
      <s-text color="subdued">{translateUi('editor:placementWorkflowPreview.maxArtworkSizeGuidance')}</s-text>
      <div class="placement-size-headings" aria-hidden="true">
        <span>{translateUi('editor:placementWorkflowPreview.sizeName')}</span>
        <span>{translateUi('editor:placementWorkflowPreview.scale')}</span>
      </div>
      {sizes.map((size) => (
        <div class="placement-size-row" key={size.id}>
          <s-text-field
            label={translateUi('editor:placementWorkflowPreview.sizeName')}
            data-editor-name-field
            labelAccessibilityVisibility="exclusive"
            value={size.name}
            error={fieldError(`sizes.${size.id}.name`)}
            data-field-invalid={!!fieldError(`sizes.${size.id}.name`)}
            onInput={(event) =>
              onChange(
                sizes.map((entry) => (entry.id === size.id ? { ...entry, name: event.currentTarget.value } : entry)),
              )
            }
          />
          <DecimalField
            label={translateUi(
              size.heightPercent !== undefined
                ? 'editor:placementWorkflowPreview.legacyWidthScale'
                : 'editor:placementWorkflowPreview.areaScale',
            )}
            labelAccessibilityVisibility="exclusive"
            value={size.widthPercent}
            description={realSize(size)}
            error={fieldError(`sizes.${size.id}.widthPercent`)}
            data-field-invalid={!!fieldError(`sizes.${size.id}.widthPercent`)}
            onValue={(value) =>
              onChange(sizes.map((entry) => (entry.id === size.id ? { ...entry, widthPercent: value } : entry)))
            }
          />
          {size.heightPercent !== undefined && (
            <DecimalField
              label={translateUi('editor:placementWorkflowPreview.legacyHeightScale')}
              value={size.heightPercent}
              description={realSize(size)}
              error={fieldError(`sizes.${size.id}.heightPercent`)}
              data-field-invalid={!!fieldError(`sizes.${size.id}.heightPercent`)}
              onValue={(value) =>
                onChange(sizes.map((entry) => (entry.id === size.id ? { ...entry, heightPercent: value } : entry)))
              }
            />
          )}
          <s-button
            icon="view"
            variant={previewedSizeId === size.id ? 'secondary' : 'tertiary'}
            accessibilityLabel={translateUi(
              previewedSizeId === size.id
                ? 'editor:placementWorkflowPreview.exitPreviewForSize'
                : 'editor:placementWorkflowPreview.previewSizeNamed',
              {
                sizeName: size.name || translateUi('editor:placementWorkflowPreview.unnamedSize'),
              },
            )}
            disabled={previewDisabled}
            onClick={() => onPreview(size.id)}
          />
          <s-button
            icon="delete"
            variant="tertiary"
            accessibilityLabel={translateUi('editor:placementWorkflowPreview.removeSizeNamed', {
              sizeName: size.name || translateUi('editor:placementWorkflowPreview.unnamedSize'),
            })}
            disabled={sizes.length === 1}
            onClick={() => onChange(sizes.filter((entry) => entry.id !== size.id))}
          />
          {areaMm && (
            <div class="placement-size-real">
              <s-text color="subdued">{realSize(size)}</s-text>
            </div>
          )}
        </div>
      ))}
      <s-button
        variant="tertiary"
        icon="plus"
        onClick={() =>
          onChange([
            ...sizes,
            {
              id: crypto.randomUUID(),
              name: nextItemName(
                translateUi('editor:placementWorkflowPreview.defaultNames.size'),
                sizes.map((size) => size.name),
              ),
              widthPercent: defaultNewSizeScale(sizes),
              prices: {},
            },
          ])
        }
      >
        {translateUi('editor:placementWorkflowPreview.addSize')}
      </s-button>
    </section>
  );
}
