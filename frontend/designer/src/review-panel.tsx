import { useState } from 'preact/hooks';
import type { ProductConfig } from './config';
import { useLocale } from './customer-locale';
import { DesignRow } from './design-rows';
import { FileName, useArtworkName } from './file-name';
import { itemCount } from './item-count';
import { IconChevronDown, IconChevronUp, IconCloudUpload } from './legacy-icons';
import type { Artwork, Print, Quantities } from './model';
import { createProductModel } from './model';
import { resolveOptionPresentation } from './option-presentation';
import { printSizeLabel } from './position-geometry';
import { blurryPlacements, printQualityNotes } from './print-quality';
import { type DesignerQuoteReview, reviewMoney } from './quote-review';

interface ReviewPanelProps {
  quoteStatus?: 'loading' | 'unavailable';
  productionChoices?: Record<string, string>;
  quoteReview?: DesignerQuoteReview;
  /** The items to price each print for; absent when those prices don't add up to the quote. */
  printQuantity?: number;
  /** The design comes from the cart. */
  onSelectQuoteGroup?: (id: string) => void;
  config: ProductConfig;
  prints: Print[];
  artworks: Artwork[];
  quantities: Quantities;
  colorRows: string[];
  /** The colour in the picture. */
  color: string;
  onSelectColor: (color: string) => void;
  onEditArtwork: (id: string) => void;
  onEditQuantities: () => void;
}

export function ReviewPanel({
  config,
  productionChoices,
  prints,
  artworks,
  quantities,
  colorRows,
  color,
  onSelectColor,
  onEditArtwork,
  onEditQuantities,
  quoteReview,
  quoteStatus,
  printQuantity,
  onSelectQuoteGroup,
}: ReviewPanelProps) {
  const { t, formatLocale, moneyLocale } = useLocale();
  const optionPresentation = resolveOptionPresentation(config.optionPresentation);
  const { rowOption } = optionPresentation;
  const { positionFor, methodFor, printPrice, unitPrice, money, basePriceRange, moneyRange, isCombinationAvailable } =
    createProductModel(config, moneyLocale);
  function displayPrintSizeLabel(position: ProductConfig['positions'][number], sizeIndex: number): string {
    return printSizeLabel(position, sizeIndex, (dimension) =>
      t('customer:positioning.centimeters', { dimension: String(dimension) }),
    );
  }
  const unit = unitPrice(prints);
  const baseRange = basePriceRange(quantities);
  const decoration = unit - config.basePrice;
  const rows = colorRows
    .map((id) => ({
      color: config.colors.find((color) => color.id === id),
      sizes: config.sizes
        .map((size) => ({
          ...size,
          quantity: quantities[`${id}:${size.id}`] ?? 0,
        }))
        .filter((size) => size.quantity > 0),
    }))
    .filter((row) => row.color && row.sizes.length);
  const firstPrint = prints[0];
  const blurry = blurryPlacements(prints, artworks, positionFor, isCombinationAvailable);
  return (
    <>
      <div className="section-heading">
        <h2>{t('customer:steps.review')}</h2>
      </div>
      {!!quoteReview?.leavingQuantity && (
        <p className="review-leaving" role="status">
          {quoteReview.leavingQuantity === 1 && quoteReview.leavingName
            ? t('customer:review.leavingNamed', { productName: quoteReview.leavingName })
            : t('customer:review.leaving', itemCount(quoteReview.leavingQuantity, formatLocale))}
        </p>
      )}
      {config.productionOptions?.map((option) => (
        <section className="review-section" key={option.id}>
          <div className="section-label">
            <h3>{option.label}</h3>
            <button
              type="button"
              className="text-action"
              aria-label={t('customer:review.editOption', { optionLabel: option.label })}
              onClick={onEditQuantities}
            >
              {t('customer:review.edit')}
            </button>
          </div>
          <p>
            {option.values.find((value) => value.id === productionChoices?.[option.id])?.label ??
              t('common:summary.unavailable')}
          </p>
        </section>
      ))}
      <section className="review-section" aria-labelledby="review-artwork-title">
        <div className="section-label">
          <h3 id="review-artwork-title">{t('customer:review.artwork')}</h3>
          {firstPrint && (
            <button
              type="button"
              className="text-action"
              aria-label={t('customer:review.editArtwork')}
              onClick={() => onEditArtwork(firstPrint.id)}
            >
              {t('customer:review.edit')}
            </button>
          )}
        </div>
        <div className="review-artworks">
          {prints.map((print) => {
            const position = positionFor(print.id);
            const artwork = artworks.find((art) => art.id === print.artworkId);
            const price = printQuantity === undefined ? undefined : printPrice(print);
            return (
              <ReviewArtwork
                key={print.id}
                positionId={print.id}
                positionName={position.name}
                methodLabel={methodFor(print.method).label}
                sizeLabel={displayPrintSizeLabel(position, print.size)}
                artwork={artwork}
                {...(price !== undefined &&
                  printQuantity !== undefined && {
                    price: price ? money(price * printQuantity) : t('customer:chrome.included'),
                    ...(price &&
                      printQuantity > 1 && {
                        calculation: `${itemCount(printQuantity, formatLocale).formattedCount} × ${money(price)}`,
                      }),
                  })}
                customPosition={Boolean(
                  print.position &&
                    (Math.abs(print.position.x - position.x) > 0.01 || Math.abs(print.position.y - position.y) > 0.01),
                )}
                onEdit={onEditArtwork}
              />
            );
          })}
        </div>
        {printQualityNotes(blurry, { t, formatLocale }).map((note) => (
          <p className="print-quality-note" key={note}>
            {note}
          </p>
        ))}
      </section>
      <section className="review-section" aria-labelledby="review-items-title">
        <div className="section-label">
          <h3 id="review-items-title">{t('customer:review.items')}</h3>
          <button
            type="button"
            className="text-action"
            aria-label={t('customer:review.editQuantities')}
            onClick={onEditQuantities}
          >
            {t('customer:review.edit')}
          </button>
        </div>
        <ul className="review-items" aria-label={t('customer:review.items')}>
          {rows.map((row) => {
            if (!row.color) return null;
            const { id } = row.color;
            const count = row.sizes.reduce((sum, size) => sum + size.quantity, 0);
            const name = (
              <>
                {rowOption.display === 'swatch' && row.color.hex && (
                  <span className="mini-swatch" style={{ background: row.color.hex }} aria-hidden="true" />
                )}
                <span>
                  {row.color.nameSource === 'default-variant'
                    ? config.productName
                    : row.color.nameSource === 'generic-selection'
                      ? (config.optionPresentation?.columnOption.label ?? t('customer:options.selectionFallback'))
                      : row.color.name}
                </span>
              </>
            );
            const countLabel = (
              <span className="review-option-count">
                {t('customer:review.itemCount', itemCount(count, formatLocale))}
              </span>
            );
            return (
              <li key={id}>
                {rows.length > 1 ? (
                  <h4>
                    <button
                      type="button"
                      className="review-option-heading review-option-button"
                      aria-pressed={color === id}
                      onClick={() => onSelectColor(id)}
                    >
                      <span className="review-option-name">{name}</span>
                      {countLabel}
                    </button>
                  </h4>
                ) : (
                  <div className="review-option-heading">
                    <h4 className="review-option-name">{name}</h4>
                    {countLabel}
                  </div>
                )}
                {row.color.nameSource !== 'default-variant' && (
                  <dl className={`review-size-list${rowOption.display === 'named-choice' ? ' named-choice-list' : ''}`}>
                    {row.sizes.map((size) => (
                      <div key={size.id}>
                        <dt>{size.label}</dt>
                        <dd>
                          <span aria-hidden="true">× </span>
                          {size.quantity}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      {!quoteReview?.groups.some((group) => group.baseTotalMinor !== undefined) && (
        <details className="review-pricing">
          <summary>
            <span>{t('customer:review.pricePerItem')}</span>
            <strong>
              <bdi>
                {quoteStatus
                  ? t(quoteStatus === 'loading' ? 'customer:chrome.calculatingQuote' : 'common:summary.unavailable')
                  : moneyRange([baseRange[0] + decoration, baseRange[1] + decoration])}
              </bdi>
            </strong>
            <DisclosureIcon />
          </summary>
          <dl className="review-costs">
            <div>
              <dt>{t('customer:review.baseItem')}</dt>
              <dd>
                <bdi>
                  {quoteStatus
                    ? t(quoteStatus === 'loading' ? 'customer:chrome.calculatingQuote' : 'common:summary.unavailable')
                    : moneyRange(baseRange)}
                </bdi>
              </dd>
            </div>
            {prints.map((print) => (
              <div key={print.id}>
                <dt>{positionFor(print.id).name}</dt>
                <dd>
                  <bdi>
                    {quoteStatus
                      ? t(quoteStatus === 'loading' ? 'customer:chrome.calculatingQuote' : 'common:summary.unavailable')
                      : printPrice(print)
                        ? money(printPrice(print))
                        : t('customer:chrome.included')}
                  </bdi>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {quoteReview && quoteReview.groups.length > 1 && (
        <section className="review-section review-design-totals" aria-labelledby="review-design-totals-title">
          <div className="section-label">
            <h3 id="review-design-totals-title">{t('customer:review.designTotals')}</h3>
          </div>
          <ul className="review-groups">
            {quoteReview.groups.map((group) => {
              const current = group.id === quoteReview.currentGroupId;
              return (
                <DesignRow
                  key={group.id}
                  group={group}
                  current={current}
                  aside={
                    <bdi className="review-group-total">
                      {quoteStatus
                        ? t(
                            quoteStatus === 'loading'
                              ? 'customer:chrome.calculatingQuote'
                              : 'common:summary.unavailable',
                          )
                        : group.totalMinor !== undefined
                          ? reviewMoney(quoteReview, group.totalMinor, moneyLocale)
                          : t('common:summary.unavailable')}
                    </bdi>
                  }
                  onSelect={
                    group.editable && onSelectQuoteGroup && !current ? () => onSelectQuoteGroup(group.id) : undefined
                  }
                />
              );
            })}
          </ul>
        </section>
      )}
      {prints.some((print) => print.artworkId === 'later') && (
        <p className="review-artwork-note">
          {t('customer:review.artworkRequiredBeforeProduction')} {t('customer:review.artworkLaterNextStep')}
        </p>
      )}
      <p className="preview-disclaimer">{t('customer:review.previewDisclaimer')}</p>
    </>
  );
}

function DisclosureIcon() {
  return (
    <>
      <IconChevronDown className="when-closed" size={16} aria-hidden="true" />
      <IconChevronUp className="when-open" size={16} aria-hidden="true" />
    </>
  );
}

interface ReviewArtworkProps {
  positionId: string;
  positionName: string;
  methodLabel: string;
  sizeLabel: string;
  price?: string;
  /** How the price is made up, such as "25 × €5.00". */
  calculation?: string;
  artwork: Artwork | undefined;
  customPosition: boolean;
  onEdit: (id: string) => void;
}
function ReviewArtwork({
  positionId,
  positionName,
  methodLabel,
  sizeLabel,
  price,
  calculation,
  artwork,
  customPosition,
  onEdit,
}: ReviewArtworkProps) {
  const { t } = useLocale();
  const artworkName = useArtworkName();
  const [truncated, setTruncated] = useState(false);
  const method = (
    <span>
      {customPosition
        ? t('customer:review.methodSizeCustom', {
            methodLabel,
            sizeLabel,
            customPosition: t('customer:review.customPosition'),
          })
        : t('customer:review.methodSize', { methodLabel, sizeLabel })}
    </span>
  );
  return (
    <article className="review-artwork">
      <button type="button" className="review-edit" onClick={() => onEdit(positionId)}>
        <span className="artwork-thumb">
          {artwork ? <img src={artwork.url} alt="" width={36} height={36} /> : <IconCloudUpload size={20} />}
        </span>
        <span className="review-artwork-info">
          {price ? (
            <>
              <span className="review-artwork-head review-artwork-cost">
                <strong>{positionName}</strong>
                <bdi>{price}</bdi>
              </span>
              <span className="review-artwork-head review-artwork-cost">
                {method}
                {calculation && <bdi>{calculation}</bdi>}
              </span>
            </>
          ) : (
            <span className="review-artwork-head">
              <strong>{positionName}</strong>
              {method}
            </span>
          )}
          <span className="review-artwork-filename">
            {artwork ? (
              <FileName name={artwork.name} onTruncationChange={setTruncated} />
            ) : (
              t('customer:review.artworkToFollow')
            )}
          </span>
        </span>
        {/* The name is the visible row text, then the action, so it contains what is shown (WCAG 2.5.3). */}
        <span className="sr-only">{t('customer:review.editPositionArtwork', { positionName })}</span>
      </button>
      {artwork && truncated && (
        <details className="review-filename">
          <summary>
            {t('customer:files.fullFilename')}
            <DisclosureIcon />
          </summary>
          <div className="full-review-filename">{artworkName(artwork.name)}</div>
        </details>
      )}
    </article>
  );
}
