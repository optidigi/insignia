/** Measuring the product image in the placement editor: the known-length form and the resulting size estimate. */
import { useRef } from 'preact/hooks';
import { DecimalField } from '../components/DecimalField.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { percentFraction, percentText, rememberShownPercent, type ShownPercents } from '../shared/decimal-input.mts';
import { approximatePlacementDimensions, type PlacementCalibration } from './placement-calibration.mts';
import type { EditorPlacement, EditorView } from './placement-workflow-model.mts';
import type { PlacementWorkspaceEvent, PlacementWorkspaceMode } from './placement-workflow-state.mts';

export function PlacementMeasurementControls({
  measurement,
  calibrated,
  dispatch,
  onApply,
  onCancel,
  onClear,
}: {
  measurement: Extract<PlacementWorkspaceMode, { kind: 'measuring' }>;
  calibrated: boolean;
  dispatch(event: PlacementWorkspaceEvent): void;
  onApply(): void;
  onCancel(): void;
  onClear(): void;
}) {
  const { t: translateUi } = useAdminLocale();
  const shownPoints = useRef<ShownPercents>(new Map()).current;
  return (
    <section
      class="placement-calibration-form placement-measure-controls"
      aria-label={translateUi('editor:placementWorkflowPreview.imageMeasurement')}
    >
      <div class="placement-measure-heading">
        <div>
          <s-text type="strong">{translateUi('editor:placementWorkflowPreview.measureImage')}</s-text>
        </div>
        <div class="placement-measure-actions">
          <s-button
            variant="tertiary"
            icon="x"
            accessibilityLabel={translateUi('editor:placementWorkflowPreview.cancel')}
            onClick={onCancel}
          />
        </div>
      </div>
      <form
        class="placement-measure-field-row"
        onSubmit={(event) => {
          event.preventDefault();
          onApply();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            onApply();
          }
        }}
      >
        <div>
          <DecimalField
            label={translateUi('editor:placementWorkflowPreview.knownLength')}
            name="reference-length"
            suffix="cm"
            value={measurement.distance}
            error={
              measurement.error === 'distance-invalid'
                ? translateUi('editor:placementWorkflowPreview.measurementLengthInvalid')
                : ''
            }
            onValue={(value) => dispatch({ type: 'measurement-distance-changed', value })}
          />
        </div>
        <div>
          <s-button variant="primary" disabled={!measurement.line} onClick={onApply}>
            {translateUi('editor:placementWorkflowPreview.apply')}
          </s-button>
        </div>
      </form>
      {measurement.error === 'points-invalid' && (
        <s-text tone="critical">{translateUi('editor:placementWorkflowPreview.measurementPointsInvalid')}</s-text>
      )}
      <details
        class="placement-details"
        open={measurement.coordinatesOpen}
        onToggle={(event) => dispatch({ type: 'measurement-coordinates-toggled', open: event.currentTarget.open })}
      >
        <summary>{translateUi('editor:placementWorkflowPreview.enterPointCoordinates')}</summary>
        <div class="placement-fields-grid">
          {(['a', 'b'] as const).flatMap((point) =>
            (['x', 'y'] as const).map((axis) => (
              <DecimalField
                key={`${point}-${axis}`}
                name={`measurement-${point}-${axis}`}
                label={translateUi('editor:placementWorkflowPreview.pointCoordinate', {
                  point: point.toUpperCase(),
                  axis: axis.toUpperCase(),
                })}
                suffix="%"
                value={
                  measurement.pointInputs[`${point}-${axis}`] ??
                  (measurement.line ? percentText(measurement.line[point][axis]) : '')
                }
                onValue={(value) => {
                  const field = `${point}-${axis}` as const;
                  if (measurement.line && measurement.pointInputs[field] === undefined)
                    rememberShownPercent(shownPoints, field, measurement.line[point][axis]);
                  const fraction = percentFraction(shownPoints, field, value);
                  dispatch({ type: 'measurement-point-changed', point, axis, value, fraction });
                }}
              />
            )),
          )}
        </div>
      </details>

      <div class="placement-measure-footer">
        {calibrated && (
          <s-button variant="tertiary" onClick={onClear}>
            {translateUi('editor:placementWorkflowPreview.clearMeasurement')}
          </s-button>
        )}
        {measurement.line && (
          <s-button variant="tertiary" onClick={() => dispatch({ type: 'measurement-redraw-requested' })}>
            {translateUi('editor:placementWorkflowPreview.redrawLine')}
          </s-button>
        )}
      </div>
    </section>
  );
}

/** Stands where the estimated size would: measuring is optional, so it says only what it is good for. */
export function PlacementMeasurementOffer({
  outdated,
  onMeasure,
}: {
  /** The image changed after it was measured, so that measurement no longer counts. */
  outdated: boolean;
  onMeasure(): void;
}) {
  const { t: translateUi } = useAdminLocale();
  return (
    <div class="placement-image-scale placement-measurement-offer" data-measurement-offer="">
      <s-text {...(outdated ? { tone: 'warning' } : { color: 'subdued' })}>
        {translateUi(
          outdated
            ? 'editor:placementWorkflowPreview.measureImageAgain'
            : 'editor:placementWorkflowPreview.measureImageOptional',
        )}
      </s-text>
      <s-button variant="tertiary" onClick={onMeasure}>
        {translateUi('editor:placementWorkflowPreview.measureImage')}
      </s-button>
    </div>
  );
}

export function PlacementImageScale({
  view,
  calibration,
  placement,
}: {
  view: EditorView;
  calibration: PlacementCalibration;
  placement?: EditorPlacement;
}) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const estimatedSize = placement ? approximatePlacementDimensions(calibration, placement.rect) : null;
  return (
    <div class="placement-image-scale">
      <div class="placement-estimate-row">
        <s-text>
          {estimatedSize
            ? translateUi('editor:placementWorkflowPreview.estimatedSize', {
                width: new Intl.NumberFormat(formatLocale, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                }).format(estimatedSize.widthCm),
                height: new Intl.NumberFormat(formatLocale, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                }).format(estimatedSize.heightCm),
              })
            : translateUi('editor:placementWorkflowPreview.imageMeasured')}
        </s-text>
        <s-button
          variant="tertiary"
          icon="info"
          accessibilityLabel={translateUi('editor:placementWorkflowPreview.aboutEstimatedDimensions')}
          commandFor="placement-estimate-info"
        />
      </div>
      <div class="placement-control-overlays">
        <s-popover id="placement-estimate-info" inlineSize="280px">
          <s-box padding="base">
            <s-stack gap="small">
              <s-text type="strong">
                {translateUi('editor:placementWorkflowPreview.basedOnYourImageMeasurement')}
              </s-text>
              <s-paragraph>
                {translateUi('editor:placementWorkflowPreview.measurementExplanation', {
                  imageName: view.name || translateUi('editor:placementWorkflowPreview.selectedImage'),
                  distance: new Intl.NumberFormat(formatLocale, { maximumFractionDigits: 2 }).format(
                    calibration.distanceCm,
                  ),
                })}{' '}
                {estimatedSize && translateUi('editor:placementWorkflowPreview.estimatedAreaExplanation')}
              </s-paragraph>
              <s-paragraph>
                {translateUi(
                  'editor:placementWorkflowPreview.photoPerspectiveAndFabricCanAffectTheEstimateCheckDimensionsBeforeProduction',
                )}
              </s-paragraph>
            </s-stack>
          </s-box>
        </s-popover>
      </div>
    </div>
  );
}
