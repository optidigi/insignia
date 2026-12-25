import type {
  CSSProperties,
  TargetedKeyboardEvent as ReactKeyboardEvent,
  TargetedPointerEvent as ReactPointerEvent,
} from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ProductConfig } from './config';
import { useLocale } from './customer-locale';
import { useArtworkName } from './file-name';
import { IconArrowLeft, IconArrowRight, IconChevronDown } from './legacy-icons';
import { LiveMessage } from './live-message';
import type { Artwork, Position, Print } from './model';
import {
  allowedCenters,
  artworkFootprint,
  availablePrintSizes,
  clampArtworkCenter,
  type PhotoPlacement,
  printAtCenter,
  printAtSize,
  printSizeLabel,
  printWidthPercentForArtwork,
  resolvePrintCenter,
  samePoint,
} from './position-geometry';
import { priceFormatter } from './price-format';
import { printedSizeText } from './printed-size';
import './inline-positioning.css';

interface SharedProps {
  config: ProductConfig;
  position: Position;
  print: Print;
  artwork: Artwork;
  imageAspectRatio: number;
  /** The chosen colours, the shown one first. Empty until every photo's shape is known. */
  photos: readonly PhotoPlacement[];
  constraintMessage?: string | undefined;
  onChange: (nextPrint: Print) => void;
}

export interface InlineArtworkProps extends Omit<SharedProps, 'config'> {
  selected: boolean;
  onSelect: () => void;
  onArtworkError?: () => void;
}

export interface InlinePositionControlsProps extends SharedProps {
  /** Why the artwork can't stay where it is, or can't be moved. */
  notice?: string | undefined;
  canUndo: boolean;
  onUndo: () => void;
  priceForSize?: ((sizeIndex: number) => number | null) | undefined;
}

interface Point {
  x: number;
  y: number;
}

interface DragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startCenter: Point;
  originalCenter: Point;
  latestCenter: Point;
  moved: boolean;
}

type MoveDirection = 'left' | 'up' | 'down' | 'right';
type PositioningAnnouncement =
  | {
      reason:
        | 'position-updated'
        | 'at-edge'
        | 'moved-to-fit'
        | 'size-changed-and-moved'
        | 'nearest-fit'
        | 'position-reset';
    }
  | { reason: 'artwork-moved'; direction: MoveDirection }
  | { reason: 'size-changed'; sizeIndex: number };

function positioningAnnouncementText(
  announcement: PositioningAnnouncement,
  t: ReturnType<typeof useLocale>['t'],
  position: Position,
): string {
  switch (announcement.reason) {
    case 'position-updated':
      return t('customer:positioning.positionUpdated');
    case 'at-edge':
      return t('customer:positioning.atAllowedEdge');
    case 'moved-to-fit':
      return t('customer:positioning.movedToFit');
    case 'size-changed-and-moved':
      return t('customer:positioning.sizeChangedAndMoved');
    case 'nearest-fit':
      return t('customer:positioning.movedToNearestPosition');
    case 'position-reset':
      return t('customer:positioning.positionReset');
    case 'size-changed':
      return t('customer:positioning.sizeChangedTo', {
        sizeLabel: printSizeLabel(position, announcement.sizeIndex, (dimension) =>
          t('customer:positioning.centimeters', { dimension: String(dimension) }),
        ),
      });
    case 'artwork-moved':
      switch (announcement.direction) {
        case 'left':
          return t('customer:positioning.artworkMovedLeft');
        case 'up':
          return t('customer:positioning.artworkMovedUp');
        case 'down':
          return t('customer:positioning.artworkMovedDown');
        case 'right':
          return t('customer:positioning.artworkMovedRight');
      }
  }
}

const KEY_NUDGE_PERCENT = 1.5;

function isPositiveAspect(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function contentSize(imageAspectRatio: number) {
  return {
    width: Math.min(1, imageAspectRatio),
    height: Math.min(1, 1 / imageAspectRatio),
  };
}

/** One step of the arrow keys or buttons; null where the artwork can't be moved. */
function nudged(
  { position, print, artwork, photos }: Pick<SharedProps, 'position' | 'print' | 'artwork' | 'photos'>,
  deltaX: number,
  deltaY: number,
  direction: MoveDirection,
): { next?: Print; announcement: PositioningAnnouncement } | null {
  const artworkAspectRatio = artwork.width / artwork.height;
  const clamp = (point: Point) => clampArtworkCenter(point, photos, print.size, artworkAspectRatio);
  const center = resolvePrintCenter(position, print);
  const start = clamp(center);
  const next = clamp({ x: center.x + deltaX, y: center.y + deltaY });
  if (!start || !next) return null;
  if (samePoint(next, center)) return { announcement: { reason: 'at-edge' } };
  return {
    next: printAtCenter(print, photos, next),
    announcement: samePoint(start, center) ? { reason: 'artwork-moved', direction } : { reason: 'nearest-fit' },
  };
}

export function InlineArtwork({
  position,
  print,
  artwork,
  imageAspectRatio,
  photos,
  constraintMessage,
  onChange,
  selected,
  onSelect,
  onArtworkError,
}: InlineArtworkProps) {
  const { t } = useLocale();
  const artworkName = useArtworkName();
  const imageRef = useRef<HTMLImageElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const artworkErrorHandler = useRef(onArtworkError);
  artworkErrorHandler.current = onArtworkError;
  const [dragCenter, setDragCenter] = useState<Point | null>(null);
  const [artworkReady, setArtworkReady] = useState(false);
  const [artworkFailed, setArtworkFailed] = useState(false);
  const [announcement, setAnnouncement] = useState<PositioningAnnouncement | null>(null);
  const artworkAspectRatio = artwork.width / artwork.height;
  const center = resolvePrintCenter(position, print);
  const range = allowedCenters(photos, print.size, artworkAspectRatio);
  const aspectReady = isPositiveAspect(imageAspectRatio);
  const imageContent = aspectReady ? contentSize(imageAspectRatio) : null;
  const widthPercent = printWidthPercentForArtwork(position, print.size, artworkAspectRatio, imageAspectRatio);
  const renderCenter = dragCenter ?? center;
  const footprint =
    aspectReady && imageContent
      ? artworkFootprint(renderCenter, widthPercent, artworkAspectRatio, imageAspectRatio)
      : null;
  const canMove = Boolean(selected && range && aspectReady && artworkReady && !artworkFailed && !constraintMessage);

  useEffect(() => {
    setArtworkReady(false);
    setArtworkFailed(false);
    const image = imageRef.current;
    if (!image?.complete) return;
    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
      setArtworkReady(true);
    } else {
      setArtworkFailed(true);
      artworkErrorHandler.current?.();
    }
  }, [artwork.url]);

  function cancelDrag(pointerId?: number) {
    const current = dragRef.current;
    if (!current || (pointerId !== undefined && current.pointerId !== pointerId)) return;
    dragRef.current = null;
    setDragCenter(null);
    if (buttonRef.current?.hasPointerCapture(current.pointerId))
      buttonRef.current.releasePointerCapture(current.pointerId);
  }

  function startDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!canMove || event.button !== 0 || event.isPrimary === false || dragRef.current) return;
    const wrapper = event.currentTarget.offsetParent;
    if (!(wrapper instanceof HTMLElement)) return;
    const bounds = wrapper.getBoundingClientRect();
    if (!bounds.width || !bounds.height || !imageContent) return;

    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startCenter: center,
      originalCenter: center,
      latestCenter: center,
      moved: false,
    };
    setDragCenter(center);
  }

  function sampleDragPoint(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    const wrapper = event.currentTarget.offsetParent;
    if (!drag || drag.pointerId !== event.pointerId || !(wrapper instanceof HTMLElement) || !imageContent || !canMove)
      return null;
    const bounds = wrapper.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return null;
    const deltaX = event.clientX - drag.startClientX;
    const deltaY = event.clientY - drag.startClientY;
    drag.moved = drag.moved || Math.hypot(deltaX, deltaY) >= 2;
    // Do not show motion that will be discarded as a click on release.
    if (!drag.moved) return null;
    const next = clampArtworkCenter(
      {
        x: drag.startCenter.x + (deltaX / (bounds.width * imageContent.width)) * 100,
        y: drag.startCenter.y + (deltaY / (bounds.height * imageContent.height)) * 100,
      },
      photos,
      print.size,
      artworkAspectRatio,
    );
    if (next) drag.latestCenter = next;
    return next;
  }

  function moveDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const next = sampleDragPoint(event);
    if (next) setDragCenter(next);
  }

  function commitDrag(pointerId: number) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;
    // Retire the gesture before releasing capture or updating the parent.
    // A later lost-capture/pointerup event must not commit it twice.
    dragRef.current = null;
    setDragCenter(null);
    if (buttonRef.current?.hasPointerCapture(pointerId)) buttonRef.current.releasePointerCapture(pointerId);
    if (!canMove || !drag.moved || samePoint(drag.latestCenter, drag.originalCenter)) return;
    onChange(printAtCenter(print, photos, drag.latestCenter));
    setAnnouncement({ reason: 'position-updated' });
  }

  function finishDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    // Some browsers deliver the release location without a final pointermove.
    sampleDragPoint(event);
    commitDrag(event.pointerId);
  }

  function nudge(deltaX: number, deltaY: number, direction: MoveDirection) {
    const step = canMove && nudged({ position, print, artwork, photos }, deltaX, deltaY, direction);
    if (!step) return;
    if (step.next) onChange(step.next);
    setAnnouncement(step.announcement);
  }

  function onArtworkKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'Escape' && dragRef.current) {
      event.preventDefault();
      event.stopPropagation();
      cancelDrag();
      return;
    }
    if (!canMove) return;
    const moves: Record<string, [number, number, MoveDirection]> = {
      ArrowUp: [0, -KEY_NUDGE_PERCENT, 'up'],
      ArrowDown: [0, KEY_NUDGE_PERCENT, 'down'],
      ArrowLeft: [-KEY_NUDGE_PERCENT, 0, 'left'],
      ArrowRight: [KEY_NUDGE_PERCENT, 0, 'right'],
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    const multiplier = event.shiftKey ? 3 : 1;
    nudge(move[0] * multiplier, move[1] * multiplier, move[2]);
  }

  const areaStyle: CSSProperties | undefined =
    selected && range && footprint && imageContent && !constraintMessage
      ? {
          left: `${(0.5 - imageContent.width / 2 + ((range.minX - footprint.width / 2) / 100) * imageContent.width) * 100}%`,
          top: `${(0.5 - imageContent.height / 2 + ((range.minY - footprint.height / 2) / 100) * imageContent.height) * 100}%`,
          width: `${(range.maxX - range.minX + footprint.width) * imageContent.width}%`,
          height: `${(range.maxY - range.minY + footprint.height) * imageContent.height}%`,
        }
      : undefined;
  const artworkStyle: CSSProperties | undefined =
    footprint && imageContent
      ? {
          left: `${(0.5 - imageContent.width / 2 + ((renderCenter.x - footprint.width / 2) / 100) * imageContent.width + (footprint.width * imageContent.width) / 200) * 100}%`,
          top: `${(0.5 - imageContent.height / 2 + ((renderCenter.y - footprint.height / 2) / 100) * imageContent.height + (footprint.height * imageContent.height) / 200) * 100}%`,
          width: `${footprint.width * imageContent.width}%`,
          height: `${footprint.height * imageContent.height}%`,
        }
      : undefined;

  return (
    <>
      {areaStyle && <div className="artwork-allowed-area" style={areaStyle} aria-hidden="true" />}
      <button
        type="button"
        ref={buttonRef}
        className={`print-overlay inline-artwork${selected ? ' selected is-selected' : ''}${dragCenter ? ' is-dragging' : ''}`}
        style={artworkStyle}
        aria-label={
          selected
            ? t('customer:positioning.moveArtwork', {
                artworkName: artworkName(artwork.name),
                positionName: position.name,
              })
            : t('customer:positioning.selectArtwork', {
                artworkName: artworkName(artwork.name),
                positionName: position.name,
              })
        }
        aria-description={selected ? t('customer:positioning.dragAndArrowInstructions') : undefined}
        aria-keyshortcuts={
          selected
            ? 'ArrowUp ArrowDown ArrowLeft ArrowRight Shift+ArrowUp Shift+ArrowDown Shift+ArrowLeft Shift+ArrowRight'
            : undefined
        }
        disabled={selected && !canMove}
        onClick={() => {
          if (!selected) onSelect();
        }}
        onKeyDown={onArtworkKeyDown}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={finishDrag}
        onPointerCancel={(event) => cancelDrag(event.pointerId)}
        onLostPointerCapture={(event) => commitDrag(event.pointerId)}
      >
        {artworkFailed || !artwork.url ? (
          <span className="inline-artwork__fallback" role="status">
            {t('customer:positioning.previewUnavailable')}
          </span>
        ) : (
          <img
            ref={imageRef}
            src={artwork.url}
            alt=""
            draggable={false}
            onLoad={() => {
              setArtworkReady(true);
              setArtworkFailed(false);
            }}
            onError={() => {
              cancelDrag();
              setArtworkReady(false);
              setArtworkFailed(true);
              onArtworkError?.();
            }}
          />
        )}
        {constraintMessage && selected && (
          <span className="sr-only" role="status">
            {constraintMessage}
          </span>
        )}
      </button>
      <LiveMessage
        event={announcement}
        text={announcement ? positioningAnnouncementText(announcement, t, position) : ''}
      />
    </>
  );
}

export function InlinePositionControls({
  config,
  position,
  print,
  artwork,
  imageAspectRatio,
  photos,
  constraintMessage,
  onChange,
  notice,
  canUndo,
  onUndo,
  priceForSize,
}: InlinePositionControlsProps) {
  const { t, formatLocale, moneyLocale } = useLocale();
  const hintId = useId();
  const artworkAspectRatio = artwork.width / artwork.height;
  const validSizes = availablePrintSizes(print, photos, artworkAspectRatio).filter(
    (sizeIndex) => priceForSize?.(sizeIndex) !== null,
  );
  const selectedSizeIsValid = validSizes.includes(print.size);
  const imageReady = isPositiveAspect(imageAspectRatio);
  const money = priceFormatter(config.currency, moneyLocale);
  const canEdit = Boolean(
    imageReady && photos.length > 0 && !constraintMessage && artwork.width > 0 && artwork.height > 0,
  );
  const canNudge = canEdit && selectedSizeIsValid && allowedCenters(photos, print.size, artworkAspectRatio) !== null;
  const [announcement, setAnnouncement] = useState<PositioningAnnouncement | null>(null);
  const printedSize = selectedSizeIsValid ? printedSizeText(position, print.size, artwork, { t, formatLocale }) : '';
  const [sizeNotice, setSizeNotice] = useState<PositioningAnnouncement | null>(null);

  function sizeLabel(sizeIndex: number): string {
    return printSizeLabel(position, sizeIndex, (dimension) =>
      t('customer:positioning.centimeters', { dimension: String(dimension) }),
    );
  }

  function chooseSize(sizeIndex: number) {
    if (!canEdit || !validSizes.includes(sizeIndex)) return;
    const next = printAtSize(print, sizeIndex, photos, artworkAspectRatio);
    const wasRepositioned = next.position !== print.position;
    onChange(next);
    setSizeNotice(wasRepositioned ? { reason: 'moved-to-fit' } : null);
    setAnnouncement(wasRepositioned ? { reason: 'size-changed-and-moved' } : { reason: 'size-changed', sizeIndex });
  }

  function resetPosition() {
    if (!canEdit || !selectedSizeIsValid) return;
    const next = printAtSize({ ...print, position: undefined }, print.size, photos, artworkAspectRatio);
    onChange(next);
    setSizeNotice(null);
    setAnnouncement({ reason: next.position ? 'nearest-fit' : 'position-reset' });
  }

  function nudge(deltaX: number, deltaY: number, direction: MoveDirection) {
    const step = canNudge && nudged({ position, print, artwork, photos }, deltaX, deltaY, direction);
    if (!step) return;
    if (step.next) onChange(step.next);
    setSizeNotice(null);
    setAnnouncement(step.announcement);
  }

  const priceLabel = (sizeIndex: number) => {
    if (config.artworkOnly) return '';
    if (priceForSize) {
      const cents = priceForSize(sizeIndex);
      if (cents === null) return t('customer:chrome.unavailable');
      return cents > 0 ? `+${money(cents)}` : t('customer:chrome.included');
    }
    const cents = position.sizePrices[sizeIndex] ?? 0;
    return cents > 0 ? `+${money(cents)}` : t('customer:chrome.included');
  };

  return (
    <div
      className="inline-position-controls"
      id={`adjust-position-${position.id}`}
      tabIndex={-1}
      aria-describedby={notice ? undefined : hintId}
    >
      <fieldset className="inline-position-controls__sizes width-options" disabled={!canEdit || !validSizes.length}>
        <legend>
          {t('customer:positioning.decorationSize')}
          {printedSize && validSizes.length <= 6 && <span className="printed-size">{printedSize}</span>}
        </legend>
        {constraintMessage && validSizes.length > 0 && (
          <p className="inline-position-controls__message" role="status">
            {constraintMessage}
          </p>
        )}
        {validSizes.length > 6 ? (
          <label className="inline-position-controls__select">
            <span className="sr-only">{t('customer:positioning.approvedSizeSelection')}</span>
            <select
              value={selectedSizeIsValid ? print.size : ''}
              onChange={(event) => chooseSize(Number(event.currentTarget.value))}
            >
              {!selectedSizeIsValid && <option value="">{t('customer:positioning.chooseSize')}</option>}
              {validSizes.map((sizeIndex) => (
                <option value={sizeIndex} key={sizeIndex}>
                  {sizeLabel(sizeIndex)} · {priceLabel(sizeIndex)}
                </option>
              ))}
            </select>
            {printedSize && <span className="printed-size-note">{printedSize}</span>}
          </label>
        ) : validSizes.length > 0 ? (
          <fieldset
            className="inline-position-controls__presets size-options"
            style={{
              gridTemplateColumns: `repeat(${validSizes.length === 4 ? 2 : Math.min(3, validSizes.length)}, minmax(0, 1fr))`,
            }}
            aria-label={t('customer:positioning.approvedSizes')}
          >
            {validSizes.map((sizeIndex) => (
              <button
                type="button"
                key={sizeIndex}
                aria-pressed={print.size === sizeIndex}
                onClick={() => chooseSize(sizeIndex)}
              >
                <span>{sizeLabel(sizeIndex)}</span>
                {!config.artworkOnly && <small>{priceLabel(sizeIndex)}</small>}
              </button>
            ))}
          </fieldset>
        ) : (
          <p className="inline-position-controls__message" role="status">
            {constraintMessage ?? t('customer:positioning.noSizeFits')}
          </p>
        )}
        {validSizes.length > 0 && !selectedSizeIsValid && (
          <p className="inline-position-controls__message" role="status">
            {t('customer:positioning.chooseSizeThatFits')}
          </p>
        )}
      </fieldset>

      {notice && (
        <p className="inline-position-controls__message" role="status">
          {notice}
        </p>
      )}

      <details className="position-adjustments">
        <summary>
          <span>{t('customer:positioning.adjustPosition')}</span>
          <IconChevronDown size={16} aria-hidden="true" />
        </summary>
        {!notice && (
          <p className="inline-position-controls__hint" id={hintId}>
            {t('customer:positioning.dragInsideAreaInstructions')}
          </p>
        )}
        <div className="inline-position-controls__move-tools">
          <fieldset className="inline-position-controls__nudge-row" aria-label={t('customer:positioning.nudgeArtwork')}>
            <button
              type="button"
              aria-label={t('customer:positioning.moveLeft')}
              disabled={!canNudge}
              onClick={() => nudge(-KEY_NUDGE_PERCENT, 0, 'left')}
            >
              <IconArrowLeft size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t('customer:positioning.moveUp')}
              disabled={!canNudge}
              onClick={() => nudge(0, -KEY_NUDGE_PERCENT, 'up')}
            >
              <IconArrowRight size={18} style={{ transform: 'rotate(-90deg)' }} />
            </button>
            <button
              type="button"
              aria-label={t('customer:positioning.moveDown')}
              disabled={!canNudge}
              onClick={() => nudge(0, KEY_NUDGE_PERCENT, 'down')}
            >
              <IconArrowRight size={18} style={{ transform: 'rotate(90deg)' }} />
            </button>
            <button
              type="button"
              aria-label={t('customer:positioning.moveRight')}
              disabled={!canNudge}
              onClick={() => nudge(KEY_NUDGE_PERCENT, 0, 'right')}
            >
              <IconArrowRight size={18} aria-hidden="true" />
            </button>
          </fieldset>
          <div className="inline-position-controls__actions">
            <button
              className="text-action"
              type="button"
              disabled={!canEdit || !selectedSizeIsValid}
              onClick={resetPosition}
            >
              {t('customer:positioning.resetPosition')}
            </button>
            <button
              className="text-action"
              type="button"
              aria-label={t('customer:positioning.undoPositionChange')}
              disabled={!canUndo}
              onClick={onUndo}
            >
              {t('customer:positioning.undo')}
            </button>
          </div>
        </div>
      </details>
      {sizeNotice && (
        <p className="inline-position-controls__note">{positioningAnnouncementText(sizeNotice, t, position)}</p>
      )}
      <LiveMessage
        event={announcement}
        text={announcement ? positioningAnnouncementText(announcement, t, position) : ''}
      />
    </div>
  );
}
