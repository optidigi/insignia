import type { AdminTranslator } from '@insignia/ui-localization/admin';
/** Shared selected image assignment controls, embedded in the existing view settings. */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import {
  hasOtherShape,
  type LinkedPhotos,
  linkedGroupPhotos,
  regroupWithLinkedPhotos,
} from './placement-linked-photos.mts';
import type { PhotoLoads } from './placement-photo-load.mts';
import {
  confirmVariantPhotoAlignments,
  filterVariantPhotoGroups,
  getRegroupedVariantPhotoGroupKey,
  getVariantPhotoGroupingImpact,
  getVariantPhotoGroups,
  resolveVariantPhotoView,
  setVariantPhotoImage,
  VariantPhotoError,
  type VariantPhotoErrorReason,
} from './placement-variant-photos.mts';
import type { PlacementProduct, PlacementRect } from './placement-workflow-model.mts';

const sharedPreviewValue = '__shared-image__';
/** Polaris reports an empty option value as the option's label, so "no option" needs a value of its own (#1107). */
const noOptionValue = '__no-option__';

function groupingImpactMessage(
  impact: ReturnType<typeof getVariantPhotoGroupingImpact>,
  t: AdminTranslator,
  locale: string,
): string | null {
  const { sharedImageAssignments, alignmentReviewAssignments } = impact;
  if (!sharedImageAssignments && !alignmentReviewAssignments) return null;
  if (sharedImageAssignments && alignmentReviewAssignments) {
    return [
      t('editor:variantPanel.regroupShared', {
        count: sharedImageAssignments,
        formattedCount: new Intl.NumberFormat(locale).format(sharedImageAssignments),
      }),
      t('editor:variantPanel.regroupReview', {
        count: alignmentReviewAssignments,
        formattedCount: new Intl.NumberFormat(locale).format(alignmentReviewAssignments),
      }),
    ].join(' ');
  }
  if (sharedImageAssignments)
    return t('editor:variantPanel.regroupShared', {
      count: sharedImageAssignments,
      formattedCount: new Intl.NumberFormat(locale).format(sharedImageAssignments),
    });
  return t('editor:variantPanel.regroupReview', {
    count: alignmentReviewAssignments,
    formattedCount: new Intl.NumberFormat(locale).format(alignmentReviewAssignments),
  });
}

/** Shopify's copy of 400 pixels wide: a product can have hundreds of photos. An upload has no copies. */
function smallCopy(address: string): string {
  const url = URL.parse(address);
  if (url?.hostname !== 'cdn.shopify.com') return address;
  url.searchParams.set('width', '400');
  return url.href;
}

const areaStyle = ({ centerX, centerY, width, height }: PlacementRect) => ({
  left: `${(centerX - width / 2) * 100}%`,
  top: `${(centerY - height / 2) * 100}%`,
  width: `${width * 100}%`,
  height: `${height * 100}%`,
});

type VariantPhotoSelectorProps = {
  product: PlacementProduct;
  value: string | null;
  onChange(value: string | null): void;
  disabled?: boolean;
};

/** Selecting a preview image does not change the scope of shared artwork edits. */
export function VariantPhotoSelector({ product, value, onChange, disabled }: VariantPhotoSelectorProps) {
  const { t: translateUi } = useAdminLocale();
  const groups = getVariantPhotoGroups(product);
  if (!groups.length) return null;
  const label =
    product.variantPhotos?.groupingOptionIds
      .map((id) => product.variantPhotos?.options.find((option) => option.id === id)?.name)
      .filter(Boolean)
      .join(' / ') || translateUi('editor:variantPanel.productVariant');
  return (
    <div class="variant-photo-selector">
      <span class="variant-photo-selector__label" aria-hidden="true">
        {label}
      </span>
      <div class="variant-photo-selector__field">
        <s-select
          label={label}
          labelAccessibilityVisibility="exclusive"
          disabled={disabled}
          value={groups.some((group) => group.key === value) ? (value ?? sharedPreviewValue) : sharedPreviewValue}
          onChange={(event) =>
            onChange(event.currentTarget.value === sharedPreviewValue ? null : event.currentTarget.value)
          }
        >
          <s-option value={sharedPreviewValue}>{translateUi('editor:variantPanel.sharedImage')}</s-option>
          {groups.map((group) => (
            <s-option key={group.key} value={group.key}>
              {group.label}
            </s-option>
          ))}
        </s-select>
      </div>
    </div>
  );
}

type VariantPhotoPanelProps = {
  product: PlacementProduct;
  viewId: string;
  linkedPhotos?: LinkedPhotos | undefined;
  activeGroupKey: string | null;
  onSelectGroup(key: string | null): void;
  onChange(product: PlacementProduct): void;
  onChooseImage(groupKeys: string[]): void;
  onReviewAlignment?(groupKey: string): void;
  onImageStatus?(url: string, failed: boolean): void;
  imageLoads: PhotoLoads;
  onRetryImage(url: string): void;
};

export default function PlacementVariantPhotoPanel({
  product,
  viewId,
  linkedPhotos = new Map(),
  activeGroupKey,
  onSelectGroup,
  onChange,
  onChooseImage,
  onReviewAlignment,
  onImageStatus,
  imageLoads,
  onRetryImage,
}: VariantPhotoPanelProps) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'missing' | 'review'>('all');
  const [editingGrouping, setEditingGrouping] = useState(false);
  const [draftOptions, setDraftOptions] = useState<string[]>([]);
  const [error, setError] = useState<VariantPhotoErrorReason | 'grouping-failed' | 'shared-failed' | null>(null);
  const headingId = useId();
  const section = useRef<HTMLElement>(null);
  const setup = product.variantPhotos;
  const groups = getVariantPhotoGroups(product);
  const groupSignature = groups.map((group) => group.key).join('|');
  useEffect(() => {
    setSelectedKeys([]);
    setQuery('');
    setStatusFilter('all');
    setError(null);
  }, [viewId, groupSignature]);
  useEffect(() => setSelectedKeys([]), [product.variantPhotos?.assignments]);
  if (!setup || !product.views.some((view) => view.id === viewId)) return null;

  const view = product.views.find((item) => item.id === viewId);
  const selected = selectedKeys.filter((key) => groups.some((group) => group.key === key));
  const cards = groups.map((group) => {
    const resolved = resolveVariantPhotoView(product, viewId, group.key);
    const imageUrl = resolved.status === 'ready' ? resolved.view.imageUrl : '';
    return { group, resolved, imageUrl, otherShape: hasOtherShape(product, viewId, group.key) };
  });
  const missing = cards.filter(({ resolved }) => resolved.status === 'missing');
  const review = cards.filter(({ resolved }) => resolved.needsAlignmentReview);
  const found = new Set(filterVariantPhotoGroups(product, query, formatLocale).map(({ key }) => key));
  const shown = (statusFilter === 'all' ? cards : statusFilter === 'missing' ? missing : review).filter(({ group }) =>
    found.has(group.key),
  );
  // Photos of another shape come first: there the area is the most likely to sit wrong.
  const visibleCards = [...shown.filter(({ otherShape }) => otherShape), ...shown.filter((card) => !card.otherShape)];
  const visibleGroups = visibleCards.map(({ group }) => group);
  const toConfirm = visibleCards.filter(({ group, resolved, imageUrl, otherShape }) => {
    const load = imageLoads[imageUrl]?.status;
    return (
      resolved.needsAlignmentReview &&
      resolved.status === 'ready' &&
      resolved.alignmentValid &&
      load !== 'failed' &&
      load !== 'retrying' &&
      (selected.length ? selected.includes(group.key) : !otherShape)
    );
  });
  const linked = linkedGroupPhotos(product, linkedPhotos).photos;
  const fromShopify = setup.assignments.some(
    ({ viewId: id, groupKey, imageId }) => id === viewId && !!imageId && linked.get(groupKey) === imageId,
  );
  const selectedVisibleCount = visibleGroups.filter((group) => selected.includes(group.key)).length;
  const allVisibleSelected = visibleGroups.length > 0 && selectedVisibleCount === visibleGroups.length;
  const groupingNames = setup.groupingOptionIds.flatMap((id) => {
    const option = setup.options.find((item) => item.id === id);
    return option ? [option.name] : [];
  });
  const groupingList = new Intl.ListFormat(formatLocale, { type: 'conjunction' }).format(groupingNames);
  const firstOption = draftOptions[0] ?? '';
  const savedGroupingOptions = [...setup.groupingOptionIds];
  const otherOptions = setup.options.filter((option) => option.id !== firstOption);
  const regrouped = () => regroupWithLinkedPhotos(product, draftOptions.filter(Boolean), linkedPhotos);
  const groupingImpact =
    editingGrouping && !draftOptions.includes('')
      ? getVariantPhotoGroupingImpact(product, regrouped())
      : { sharedImageAssignments: 0, alignmentReviewAssignments: 0 };
  const groupingImpactCopy = groupingImpactMessage(groupingImpact, translateUi, formatLocale);

  function toggleGroup(key: string, checked: boolean) {
    setSelectedKeys((current) => (checked ? [...new Set([...current, key])] : current.filter((id) => id !== key)));
  }
  function editGrouping() {
    setDraftOptions(savedGroupingOptions);
    setEditingGrouping(true);
    setError(null);
  }
  function applyGrouping() {
    try {
      const nextProduct = regrouped();
      const nextGroups = getVariantPhotoGroups(nextProduct);
      onChange(nextProduct);
      setEditingGrouping(false);
      setSelectedKeys([]);
      onSelectGroup(getRegroupedVariantPhotoGroupKey(activeGroupKey, groups, nextGroups));
      setError(null);
    } catch (reason) {
      setError(reason instanceof VariantPhotoError ? reason.reason : 'grouping-failed');
    }
  }
  function useSharedImages() {
    try {
      onChange(setVariantPhotoImage(product, viewId, selected, null, { useShared: true }));
      setSelectedKeys([]);
      setError(null);
    } catch (reason) {
      setError(reason instanceof VariantPhotoError ? reason.reason : 'shared-failed');
    }
  }

  function confirmPhotos() {
    onChange(
      confirmVariantPhotoAlignments(
        product,
        viewId,
        toConfirm.map(({ group }) => group.key),
      ),
    );
    // The button goes when nothing is left to confirm.
    requestAnimationFrame(() => section.current?.focus({ preventScroll: true }));
  }

  return (
    <section
      ref={section}
      class="variant-photo-panel"
      data-variant-photo-panel
      data-unapplied-choice={editingGrouping || selected.length > 0 ? '' : undefined}
      tabIndex={-1}
      aria-labelledby={headingId}
    >
      <div class="variant-photo-panel__heading">
        <s-heading id={headingId}>
          {translateUi('editor:variantPanel.viewImages', { viewName: view?.name ?? '' })}
        </s-heading>
        {!editingGrouping && setup.options.length > 0 && (
          <s-button variant="tertiary" icon="select" onClick={editGrouping}>
            {groupingNames.length
              ? translateUi('editor:variantPanel.groupBy', { options: groupingList })
              : translateUi('editor:variantPanel.group')}
          </s-button>
        )}
      </div>
      {editingGrouping ? (
        <div class="variant-photo-panel__grouping">
          <s-select
            label={translateUi('editor:variantPanel.photosVaryBy')}
            details={translateUi('editor:variantPanel.groupingScope')}
            value={firstOption || noOptionValue}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setDraftOptions(
                next === noOptionValue ? [] : [next, ...draftOptions.slice(1).filter((id) => id && id !== next)],
              );
            }}
          >
            <s-option value={noOptionValue}>{translateUi('editor:variantPanel.sameImageForAllVariants')}</s-option>
            {setup.options.map((option) => (
              <s-option key={option.id} value={option.id}>
                {option.name}
              </s-option>
            ))}
          </s-select>
          <s-text color="subdued">
            {translateUi('editor:variantPanel.methodsDecorationSizesAndPricesStayTheSameAcrossVariants')}
          </s-text>
          {firstOption &&
            draftOptions.slice(1).map((optionId, index) => (
              <s-select
                key={index}
                label={translateUi(
                  index === 0 ? 'editor:variantPanel.alsoVariesBy' : 'editor:variantPanel.additionalOption',
                )}
                value={optionId || noOptionValue}
                onChange={(event) => {
                  const next = [...draftOptions];
                  const value = event.currentTarget.value;
                  next[index + 1] = value === noOptionValue ? '' : value;
                  setDraftOptions(next);
                }}
              >
                <s-option value={noOptionValue}>{translateUi('editor:variantPanel.chooseAnOption')}</s-option>
                {otherOptions
                  .filter((option) => option.id === optionId || !draftOptions.includes(option.id))
                  .map((option) => (
                    <s-option key={option.id} value={option.id}>
                      {option.name}
                    </s-option>
                  ))}
              </s-select>
            ))}
          {firstOption && draftOptions.length < setup.options.length && !draftOptions.includes('') && (
            <s-button variant="tertiary" icon="plus" onClick={() => setDraftOptions([...draftOptions, ''])}>
              {translateUi('editor:variantPanel.addAnotherOption')}
            </s-button>
          )}
          {draftOptions.length > 1 && (
            <s-button variant="tertiary" onClick={() => setDraftOptions(draftOptions.slice(0, -1))}>
              {translateUi('editor:variantPanel.removeLastOption')}
            </s-button>
          )}
          {groupingImpactCopy && <s-banner tone="warning">{groupingImpactCopy}</s-banner>}
          <div class="variant-photo-panel__actions">
            <s-button
              variant="secondary"
              onClick={() => {
                setEditingGrouping(false);
                setError(null);
              }}
            >
              {translateUi('editor:variantPanel.cancel')}
            </s-button>
            <s-button variant="primary" disabled={draftOptions.includes('')} onClick={applyGrouping}>
              {translateUi('editor:variantPanel.applyGrouping')}
            </s-button>
          </div>
        </div>
      ) : (
        <s-text color="subdued">
          {fromShopify
            ? translateUi('editor:variantPanel.fromShopify')
            : groupingNames.length
              ? translateUi(
                  groupingNames.length > 1
                    ? 'editor:variantPanel.onePhotoPerCombination'
                    : 'editor:variantPanel.onePhotoPerOption',
                  { options: groupingList },
                )
              : translateUi('editor:variantPanel.sameImageForAll')}
        </s-text>
      )}
      {error && <s-banner tone="critical">{translateUi(`editor:variantPanel.errors.${error}`)}</s-banner>}
      {groups.length > 0 && (
        <>
          {groups.length > 8 && (
            <div class="variant-photo-panel__filters">
              <s-search-field
                label={translateUi('editor:variantPanel.findVariantImages')}
                value={query}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
              {/* s-select keeps the text its chosen option had when it was chosen, so new counts need a new element. */}
              <s-select
                key={`${missing.length}/${groups.length}`}
                label={translateUi('editor:variantPanel.showVariantImages')}
                labelAccessibilityVisibility="exclusive"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.currentTarget.value as typeof statusFilter)}
              >
                <s-option value="all">
                  {translateUi('editor:variantPanel.allCount', {
                    formattedCount: new Intl.NumberFormat(formatLocale).format(groups.length),
                  })}
                </s-option>
                <s-option value="missing">
                  {translateUi('editor:variantPanel.missingCount', {
                    formattedCount: new Intl.NumberFormat(formatLocale).format(missing.length),
                  })}
                </s-option>
                <s-option value="review">
                  {translateUi('editor:variantPanel.reviewCount', {
                    formattedCount: new Intl.NumberFormat(formatLocale).format(review.length),
                  })}
                </s-option>
              </s-select>
            </div>
          )}
          <div class="variant-photo-panel__selection">
            <s-checkbox
              label={
                selected.length
                  ? translateUi('editor:variantPanel.selectedCount', {
                      formattedCount: new Intl.NumberFormat(formatLocale).format(selected.length),
                    })
                  : query.trim() || statusFilter !== 'all'
                    ? translateUi('editor:variantPanel.selectShown')
                    : translateUi('editor:variantPanel.selectAll')
              }
              checked={allVisibleSelected}
              indeterminate={selectedVisibleCount > 0 && !allVisibleSelected}
              disabled={visibleGroups.length === 0}
              onChange={(event) =>
                setSelectedKeys(
                  event.currentTarget.checked
                    ? [...new Set([...selected, ...visibleGroups.map((group) => group.key)])]
                    : selected.filter((key) => !visibleGroups.some((group) => group.key === key)),
                )
              }
            />
            {selected.length > 0 && (
              <s-button variant="tertiary" onClick={() => setSelectedKeys([])}>
                {translateUi('editor:variantPanel.clear')}
              </s-button>
            )}
          </div>
          {selected.length > 0 && (
            <div class="variant-photo-panel__bulk">
              <s-button variant="secondary" onClick={() => onChooseImage(selected)}>
                {translateUi('editor:variantPanel.useOneImage')}
              </s-button>
              <s-button variant="tertiary" disabled={!view?.imageUrl} onClick={useSharedImages}>
                {translateUi('editor:variantPanel.useSharedImage')}
              </s-button>
            </div>
          )}
          {review.length > 0 && (
            <div class="variant-photo-panel__check">
              <s-text>{translateUi('editor:variantPanel.checkEachPhoto')}</s-text>
              {toConfirm.length > 0 && (
                <s-button variant="secondary" onClick={confirmPhotos}>
                  {translateUi('editor:variantPanel.confirmPhotos', {
                    count: toConfirm.length,
                    formattedCount: new Intl.NumberFormat(formatLocale).format(toConfirm.length),
                  })}
                </s-button>
              )}
            </div>
          )}
          <div class="variant-photo-panel__grid">
            {visibleCards.map(({ group, resolved, imageUrl, otherShape }) => {
              const load = imageLoads[imageUrl];
              const pending = load?.status === 'retrying';
              const failed = load?.status === 'failed';
              const needsCheck = resolved.needsAlignmentReview && resolved.status === 'ready' && !failed;
              const active = activeGroupKey === group.key;
              const { imageWidth, imageHeight } = resolved.view;
              return (
                <div
                  class={`variant-photo-panel__card${active ? ' is-previewing' : ''}`}
                  key={group.key}
                  data-photo-group-key={group.key}
                >
                  <div class="variant-photo-panel__select">
                    <s-checkbox
                      label={translateUi('editor:variantPanel.selectGroup', { groupName: group.label })}
                      labelAccessibilityVisibility="exclusive"
                      checked={selected.includes(group.key)}
                      onChange={(event) => toggleGroup(group.key, event.currentTarget.checked)}
                    />
                  </div>
                  <s-clickable
                    borderRadius="base"
                    accessibilityLabel={
                      resolved.status === 'missing'
                        ? translateUi('editor:variantPanel.addViewImage', {
                            viewName: view?.name ?? '',
                            groupName: group.label,
                          })
                        : translateUi(
                            needsCheck ? 'editor:variantPanel.reviewAlignment' : 'editor:variantPanel.previewGroup',
                            { groupName: group.label },
                          )
                    }
                    onClick={() => {
                      if (resolved.status === 'missing') onChooseImage([group.key]);
                      else if (needsCheck && onReviewAlignment) onReviewAlignment(group.key);
                      else onSelectGroup(group.key);
                    }}
                  >
                    <div class="variant-photo-panel__photo">
                      {imageUrl && !failed ? (
                        <div
                          class="variant-photo-panel__frame"
                          style={{
                            aspectRatio: `${imageWidth} / ${imageHeight}`,
                            [imageWidth > imageHeight ? 'width' : 'height']: '100%',
                          }}
                        >
                          <s-image
                            key={`${imageUrl}:${load?.retries ?? 0}`}
                            src={smallCopy(imageUrl)}
                            alt=""
                            loading="lazy"
                            aspectRatio={`${imageWidth}/${imageHeight}`}
                            onLoad={() => onImageStatus?.(imageUrl, false)}
                            onError={() => onImageStatus?.(imageUrl, true)}
                          />
                          {resolved.view.placements.map(({ id, rect }) => (
                            <div key={id} class="variant-photo-panel__area" style={areaStyle(rect)} />
                          ))}
                        </div>
                      ) : (
                        <s-icon type="image" />
                      )}
                    </div>
                  </s-clickable>
                  <div class="variant-photo-panel__facts">
                    <s-text>{group.label}</s-text>
                    <s-text color="subdued">
                      {translateUi(
                        resolved.imageSource === 'shared'
                          ? 'editor:variantPanel.sharedVariants'
                          : 'editor:variantPanel.variants',
                        {
                          count: group.variantIds.length,
                          formattedCount: new Intl.NumberFormat(formatLocale).format(group.variantIds.length),
                        },
                      )}
                    </s-text>
                    {pending ? (
                      <s-text color="subdued">{translateUi('editor:variantPanel.loadingImage')}</s-text>
                    ) : failed ? (
                      <s-badge tone="critical">{translateUi('editor:variantPanel.imageUnavailable')}</s-badge>
                    ) : resolved.status === 'missing' ? (
                      <s-badge>{translateUi('editor:variantPanel.imageNeeded')}</s-badge>
                    ) : resolved.needsAlignmentReview ? (
                      <s-badge tone="warning">
                        {translateUi(
                          otherShape ? 'editor:variantPanel.otherShape' : 'editor:variantPanel.checkAlignment',
                        )}
                      </s-badge>
                    ) : null}
                    {(failed || pending) && (
                      <s-button
                        variant="tertiary"
                        loading={pending}
                        accessibilityLabel={translateUi('editor:variantPanel.retryImage', { groupName: group.label })}
                        onClick={() => {
                          onRetryImage(imageUrl);
                        }}
                      >
                        {translateUi('editor:variantPanel.retry')}
                      </s-button>
                    )}
                    {(active || failed) && (
                      <s-button
                        variant="tertiary"
                        accessibilityLabel={translateUi('editor:variantPanel.chooseImage', { groupName: group.label })}
                        onClick={() => onChooseImage([group.key])}
                      >
                        {translateUi('editor:variantPanel.change')}
                      </s-button>
                    )}
                  </div>
                </div>
              );
            })}
            {visibleGroups.length === 0 && (
              <div class="variant-photo-panel__empty">
                <s-text color="subdued">{translateUi('editor:variantPanel.noMatchingVariants')}</s-text>
                <s-button
                  variant="tertiary"
                  onClick={() => {
                    setQuery('');
                    setStatusFilter('all');
                  }}
                >
                  {translateUi(
                    statusFilter === 'all' ? 'editor:variantPanel.clearSearch' : 'editor:variantPanel.showAllImages',
                  )}
                </s-button>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
