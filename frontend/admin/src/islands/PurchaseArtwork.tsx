import {
  type PurchaseGroup,
  PurchasePrivateUrlSchema,
  type PurchaseView,
  PurchaseViewSchema,
} from '@insignia/contracts';
import { formatExactCount } from '@insignia/ui-localization/core';
import type { GeometryV1 } from '@insignia/ui-visualizer/geometry';
import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks';
import AdminDisclosure from '../components/AdminDisclosure';
import AdminSkeleton from '../components/AdminSkeleton';
import ArtworkArchiveDownload from '../components/ArtworkArchiveDownload';
import ArtworkStatusBadge from '../components/ArtworkStatusBadge';
import CustomerArtworkShareLink from '../components/CustomerArtworkShareLink';
import OriginalArtworkDownload from '../components/OriginalArtworkDownload';
import PaymentStatusBadge from '../components/PaymentStatusBadge';
import PrivatePreviewImage from '../components/PrivatePreviewImage';
import PurchaseArtworkHistory from '../components/PurchaseArtworkHistory';
import PurchaseDesignPreview from '../components/PurchaseDesignPreview';
import { PurchaseDetailAsideSkeleton, PurchaseDetailSkeleton } from '../components/PurchaseDetailSkeleton';
import PurchaseItems, { PurchasedItemImage } from '../components/PurchaseItems';
import PurchaseProductionSheet from '../components/PurchaseProductionSheet';
import PurchaseVariants from '../components/PurchaseVariants';
import { useAdminLocale, withAdminLocale } from '../shared/admin-i18n.js';
import { useAdminPageReady } from '../shared/admin-page-ready';
import { authenticatedJson, isShopifyBusy, lacksOrderAccess } from '../shared/admin-request';
import { artworkDownloadPath, artworkPlace } from '../shared/artwork-file-name.ts';
import { artworkStatus, missingDesigns } from '../shared/artwork-status';
import { ordersReturnPath } from '../shared/orders-return-path';
import { startOriginalArtworkDownload } from '../shared/original-artwork-download';
import { lowResolutionPixels, productionSheetIdentity } from '../shared/production-sheet';
import { deletedSoon, formatShopDateTime, formatShopDay } from '../shared/purchase-presentation.ts';
import { nothingToMake, quantitiesOutdated } from '../shared/purchase-remaining.ts';
import { artworkRemoved, keepKnownNames } from '../shared/purchase-update.ts';
import { localizedPurchaseMoney } from '../shared/purchase-view';
import { initialRemoteReadState, remoteReadReducer } from '../shared/remote-read-state';
import { scrollInPage } from '../shared/scroll-in-page.ts';
import { reportUsage } from '../shared/usage';
import { attachmentReducer, initialAttachmentState } from './purchase-attachment-state';
import '../styles/purchase-artwork.css';
import ArtworkUpload from './ArtworkUpload';

/** How often an open, visible order page looks for news. */
const NEWS_MS = 60_000;
/** One lost read says nothing; after this many in a row the page says that it is behind. */
const FAILED_READS = 3;
const endpoint = (id: string) => `/api/purchases/v1/${encodeURIComponent(id)}`;
function Placement({
  purchase,
  group,
  placement,
  changed,
  deny,
  disabled,
  holdNews,
  latestVersion,
  onConflict,
  onJumpTarget,
}: {
  purchase: PurchaseView;
  group: PurchaseGroup;
  placement: PurchaseGroup['placements'][number];
  changed: (view: PurchaseView) => void;
  deny: (error: unknown) => void;
  disabled: boolean;
  /** Keeps newer reads off the screen until the returned function is called. */
  holdNews: () => () => void;
  /** The order's newest known artwork version, unless this placement itself was changed. */
  latestVersion: () => number;
  /** The artwork was changed elsewhere since the last read. */
  onConflict: () => void;
  onJumpTarget?: (target: (() => void) | null) => void;
}) {
  const { t, formatLocale } = useAdminLocale();
  const row = useRef<HTMLElement>(null);
  const attachButton = useRef<HTMLElementTagNameMap['s-button']>(null);
  const uploadControl = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    onJumpTarget?.(() => {
      scrollInPage(row.current, 'center');
      (uploadControl.current ?? attachButton.current)?.focus({ preventScroll: true });
    });
    return () => onJumpTarget?.(null);
  }, [onJumpTarget]);
  const previewId = useId();
  const previewOpen = useRef(false);
  const [flow, dispatchAttachment] = useReducer(attachmentReducer, '', initialAttachmentState);
  const [assetExpired, setRetentionExpired] = useState(placement.expired);
  const retentionExpired = assetExpired || Date.parse(group.payloadExpiresAt) <= Date.now();
  const accessExpiresAt =
    placement.currentExpiresAt && Date.parse(placement.currentExpiresAt) < Date.parse(group.payloadExpiresAt)
      ? placement.currentExpiresAt
      : group.payloadExpiresAt;
  const [preview, setPreview] = useState<{
    url: string;
    expiresAt: string;
    identity: string;
    aspectRatio?: number;
  } | null>(null);
  const generation = useRef(0);
  // A render may observe erasure before passive effects run. Bind every URL to
  // the exact current selection and reject responses from an earlier selection.
  // Artwork added to another placement leaves a file chosen here alone.
  const identity = JSON.stringify([
    purchase.purchaseId,
    purchase.canUploadArtwork,
    placement.currentAssetId,
    placement.currentExpiresAt,
    placement.expired,
    group.payloadExpiresAt,
  ]);
  const selected = flow.identity === identity ? flow.selected : null;
  const replacing = flow.identity === identity && flow.replacing;
  useEffect(() => (replacing ? holdNews() : undefined), [replacing]);
  const errorCode = flow.identity === identity ? flow.errorCode : null;
  const message = (() => {
    switch (errorCode) {
      case 'accessFailed':
        return t('orders:purchaseArtwork.placement.accessFailed');
      case 'artworkChanged':
        return t('orders:purchaseArtwork.placement.changed');
      case 'attachmentFailed':
        return t('orders:purchaseArtwork.placement.attachFailed');
      default:
        return '';
    }
  })();
  const busy = flow.identity === identity && flow.operation !== 'idle';
  const command = useRef<number | null>(null);
  const requestId = useRef(0);
  const latestIdentity = useRef(identity);
  latestIdentity.current = identity;
  const assetUsable =
    !!placement.currentAssetId &&
    !placement.expired &&
    !!placement.currentExpiresAt &&
    Date.parse(placement.currentExpiresAt) > Date.now() &&
    Date.parse(group.payloadExpiresAt) > Date.now();
  useEffect(() => {
    generation.current++;
    command.current = null;
    dispatchAttachment({ type: 'context-changed', identity, request: ++requestId.current });
    setPreview(null);
    setRetentionExpired(
      placement.expired || (!!placement.currentExpiresAt && Date.parse(placement.currentExpiresAt) <= Date.now()),
    );
    return () => {
      generation.current++;
      command.current = null;
    };
  }, [
    purchase.purchaseId,
    purchase.canUploadArtwork,
    placement.currentAssetId,
    placement.currentExpiresAt,
    placement.expired,
    group.payloadExpiresAt,
  ]);
  useEffect(() => {
    const next = [preview?.expiresAt, placement.currentExpiresAt, group.payloadExpiresAt]
      .filter((value): value is string => !!value)
      .map((value) => Date.parse(value));
    if (!next.length) return;
    const timer = setTimeout(
      () => {
        setPreview(null);
        if (Date.parse(accessExpiresAt) <= Date.now()) setRetentionExpired(true);
      },
      Math.max(0, Math.min(...next) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [preview, placement.currentExpiresAt, group.payloadExpiresAt, accessExpiresAt]);
  async function access(kind: 'download' | 'preview') {
    if (!assetUsable || !placement.currentAssetId || command.current !== null) return;
    const requestedIdentity = identity;
    const current = generation.current;
    const request = ++requestId.current;
    command.current = request;
    dispatchAttachment({ type: 'operation-started', identity, request, operation: kind });
    try {
      const result = PurchasePrivateUrlSchema.parse(
        await authenticatedJson(
          kind === 'download'
            ? artworkDownloadPath(purchase, placement.currentAssetId, group, placement)
            : `${endpoint(purchase.purchaseId)}/artwork/${encodeURIComponent(placement.currentAssetId)}/preview?${artworkPlace(group, placement)}`,
        ),
      );
      if (current !== generation.current || requestedIdentity !== latestIdentity.current) return;
      if (Date.parse(result.expiresAt) <= Date.now() || Date.parse(accessExpiresAt) <= Date.now())
        throw new Error('Artwork link expired');
      if (kind === 'download') {
        startOriginalArtworkDownload(result.url);
        reportUsage('artwork_file_downloaded', { version: 'current' });
      } else if (previewOpen.current) setPreview({ ...result, identity: requestedIdentity });
    } catch (e) {
      if (current === generation.current && requestedIdentity === latestIdentity.current) {
        // The shopper changed the artwork since this page read the order.
        const conflict = (e as { status?: number }).status === 409 && !isShopifyBusy(e);
        dispatchAttachment({
          type: 'operation-failed',
          identity: requestedIdentity,
          request,
          errorCode: conflict ? 'artworkChanged' : 'accessFailed',
        });
        if (conflict) onConflict();
        deny(e);
      }
    } finally {
      if (command.current === request) command.current = null;
      if (current === generation.current && requestedIdentity === latestIdentity.current)
        dispatchAttachment({ type: 'operation-finished', identity: requestedIdentity, request });
    }
  }
  async function attach() {
    if (!selected || command.current !== null || disabled || !canAttach) return;
    const current = generation.current;
    const request = ++requestId.current;
    command.current = request;
    const requestedIdentity = identity;
    dispatchAttachment({ type: 'operation-started', identity, request, operation: 'attach' });
    try {
      const result = PurchaseViewSchema.parse(
        await authenticatedJson(`${endpoint(purchase.purchaseId)}/artwork?pixels=1`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: latestVersion(),
            groupIndex: group.index,
            placementId: placement.id,
            assetId: selected,
          }),
        }),
      );
      if (current === generation.current) changed(result);
    } catch (e) {
      if (current === generation.current) {
        const conflict = (e as { status?: number }).status === 409 && !isShopifyBusy(e);
        dispatchAttachment({
          type: 'operation-failed',
          identity: requestedIdentity,
          request,
          errorCode: conflict ? 'artworkChanged' : 'attachmentFailed',
        });
        if (conflict) onConflict();
        deny(e);
      }
    } finally {
      if (command.current === request) command.current = null;
      if (current === generation.current)
        dispatchAttachment({ type: 'operation-finished', identity: requestedIdentity, request });
    }
  }
  const label =
    group.presentation?.labels.placements?.[placement.id] ??
    t('orders:purchaseArtwork.placement.fallback', {
      formattedNumber: new Intl.NumberFormat(formatLocale).format(group.placements.indexOf(placement) + 1),
    });
  const step = (group.geometry as GeometryV1 | null)?.steps?.find(({ id }) => id === placement.stepId);
  const low = assetUsable && lowResolutionPixels(step, placement.pixels, { t, formatLocale });
  const canAttach =
    purchase.canUploadArtwork === true &&
    purchase.lines.length > 0 &&
    !nothingToMake(group.variants) &&
    purchase.artworkState !== 'ARTWORK_LOCKED' &&
    !purchase.artworkEvents.some((event) => event.kind === 'LOCK') &&
    Date.parse(group.payloadExpiresAt) > Date.now();
  const replaced =
    assetUsable &&
    placement.originalArtwork.kind === 'revision' &&
    placement.originalArtwork.revisionId !== placement.currentAssetId;
  const uploadLabel =
    placement.currentAssetId || placement.originalArtwork.kind === 'revision'
      ? t('orders:purchaseArtwork.placement.replace')
      : t('orders:purchaseArtwork.placement.attach');
  return (
    <section
      ref={row}
      aria-label={t('orders:purchaseArtwork.placement.ariaLabel', { placementName: label })}
      class="purchase-placement"
    >
      <s-stack gap="small">
        <s-divider />
        <s-query-container>
          <s-grid gridTemplateColumns="@container (inline-size > 640px) 1fr auto, 1fr" gap="small" alignItems="center">
            <s-stack gap="small-300">
              <s-stack direction="inline" gap="small" alignItems="center">
                <s-text type="strong">{label}</s-text>
                {(assetUsable || !nothingToMake(group.variants)) && (
                  <s-badge tone={assetUsable ? 'neutral' : 'caution'} icon={assetUsable ? 'enabled' : 'incomplete'}>
                    {assetUsable
                      ? replaced
                        ? t('orders:purchaseArtwork.placement.status.replaced')
                        : placement.originalArtwork.kind === 'deferred'
                          ? t('orders:purchaseArtwork.placement.status.attached')
                          : t('orders:purchaseArtwork.placement.status.provided')
                      : retentionExpired
                        ? t('orders:purchaseArtwork.placement.status.unavailable')
                        : t('orders:purchaseArtwork.placement.status.needed')}
                  </s-badge>
                )}
                {low && <s-badge tone="caution">{t('orders:purchaseArtwork.placement.lowResolution')}</s-badge>}
              </s-stack>
              <s-text color="subdued">
                {group.presentation?.labels.methods?.[placement.methodId] ?? t('orders:summary.methodUnavailable')} ·{' '}
                {group.presentation?.labels.steps?.[placement.stepId] ??
                  t('orders:purchaseArtwork.placement.sizeUnavailable')}
              </s-text>
              {low && <s-text color="subdued">{low}</s-text>}
            </s-stack>
            <div class="purchase-placement-actions">
              {assetUsable && !retentionExpired && (
                <>
                  <span class="purchase-placement-action">
                    <s-button
                      variant="tertiary"
                      icon="image"
                      accessibilityLabel={t('orders:purchaseArtwork.placement.preview')}
                      interestFor={`${previewId}-hint`}
                      commandFor={previewId}
                      command="--show"
                      disabled={busy || disabled}
                      onClick={() => {
                        previewOpen.current = true;
                        void access('preview');
                      }}
                    />
                    <s-tooltip id={`${previewId}-hint`}>{t('orders:purchaseArtwork.placement.preview')}</s-tooltip>
                  </span>
                  <s-button
                    icon="download"
                    loading={busy}
                    disabled={busy || disabled}
                    onClick={() => void access('download')}
                  >
                    {t('orders:purchaseArtwork.placement.download')}
                  </s-button>
                </>
              )}
              {canAttach && !replacing && (
                <s-button
                  ref={attachButton}
                  variant={assetUsable ? 'tertiary' : 'secondary'}
                  icon={assetUsable ? 'edit' : 'upload'}
                  disabled={disabled || busy}
                  onClick={() => dispatchAttachment({ type: 'replacement-requested', identity })}
                >
                  {uploadLabel}
                </s-button>
              )}
            </div>
          </s-grid>
        </s-query-container>
        {retentionExpired && <s-text color="subdued">{t('orders:purchaseArtwork.placement.retentionEnded')}</s-text>}
        {canAttach && replacing && (
          <s-box background="subdued" padding="base" borderRadius="base">
            <s-stack gap="small">
              <ArtworkUpload
                focusRef={uploadControl}
                onPreview={() => {}}
                onAssetChange={(asset) =>
                  dispatchAttachment({ type: 'upload-selected', identity, assetId: asset?.assetId ?? null })
                }
                onAuthenticationDenied={deny}
                disabled={disabled || busy}
                allowOriginalDownload={false}
              />
              <div class="purchase-artwork-replacement-actions">
                <s-button
                  variant="primary"
                  disabled={!selected || disabled || busy}
                  loading={busy}
                  onClick={() => void attach()}
                >
                  {uploadLabel}
                </s-button>
                <s-button
                  disabled={disabled || busy}
                  onClick={() => {
                    dispatchAttachment({ type: 'replacement-cancelled', identity });
                  }}
                >
                  {t('common:actions.cancel')}
                </s-button>
              </div>
            </s-stack>
          </s-box>
        )}
        {placement.originalArtwork.kind === 'revision' &&
          placement.originalArtwork.revisionId !== placement.currentAssetId && (
            <AdminDisclosure label={t('orders:purchaseArtwork.placement.originalArtwork')}>
              <OriginalArtworkDownload
                path={artworkDownloadPath(purchase, placement.originalArtwork.revisionId, group, placement)}
                deny={deny}
              />
            </AdminDisclosure>
          )}
        {message && (
          <div role="status">
            <s-text tone="critical">{message}</s-text>
          </div>
        )}
      </s-stack>
      <s-modal
        id={previewId}
        heading={t('orders:purchaseArtwork.placement.previewHeading', { placementName: label })}
        onHide={() => {
          previewOpen.current = false;
          setPreview(null);
        }}
      >
        {assetUsable && preview?.identity === identity && Date.parse(preview.expiresAt) > Date.now() ? (
          <div class="purchase-artwork-preview-frame">
            <PrivatePreviewImage
              src={preview.url}
              alt={t('orders:purchaseArtwork.placement.previewAlt', { placementName: label })}
              aspectRatio={preview.aspectRatio}
              maxWidth={480}
              maxHeight={480}
            />
          </div>
        ) : busy ? (
          <AdminSkeleton variant="preview" label={t('orders:purchaseArtwork.placement.previewLoading')} rows={1} />
        ) : (
          <div role="status" aria-live="polite">
            <s-text>{message || t('orders:purchaseArtwork.placement.previewUnavailable')}</s-text>
          </div>
        )}
        <s-button slot="primary-action" commandFor={previewId} command="--hide">
          {t('common:actions.done')}
        </s-button>
      </s-modal>
    </section>
  );
}

/** What stands between the items and the order total; nothing when that total is only the items. */
function chargedRows(charged: PurchaseView['charged']) {
  if (!charged) return [];
  const rows = [
    ['discount', charged.discountMinor, true],
    ['shipping', charged.shippingMinor, false],
    ['taxes', charged.taxMinor ?? '0', false],
  ] as const;
  const between = rows.filter(([, amount]) => amount !== '0');
  return between.length ? [['subtotal', charged.itemsMinor, false] as const, ...between] : [];
}

function PurchaseArtwork({ purchaseId, returnTo }: { purchaseId: string; returnTo?: string }) {
  const { t, formatLocale } = useAdminLocale();
  const missingTargets = useRef(new Map<string, () => void>());
  const lastMissing = useRef<string | null>(null);
  const [read, dispatchRead] = useReducer(
    remoteReadReducer<PurchaseView>,
    undefined,
    initialRemoteReadState<PurchaseView>,
  );
  const purchase = read.value;
  const message = (() => {
    switch (read.phase) {
      case 'denied':
        return t('orders:purchaseArtwork.read.accessDenied');
      case 'missing':
        return t('orders:purchaseArtwork.read.notFound');
      case 'failed':
        return t(purchase ? 'orders:purchaseArtwork.read.refreshFailed' : 'orders:purchaseArtwork.read.loadFailed');
      default:
        return '';
    }
  })();
  const recordDate = (value: string) =>
    formatShopDateTime(formatLocale, value, purchase?.timeZone, (date) => t('orders:artworkHistory.dateUtc', { date }));
  const busy = read.phase === 'loading';
  const [now, setNow] = useState(Date.now);
  const retentionDeadlines =
    purchase?.groups.flatMap((group) => [
      Date.parse(group.payloadExpiresAt),
      ...group.placements.flatMap((placement) =>
        placement.currentAssetId && placement.currentExpiresAt ? [Date.parse(placement.currentExpiresAt)] : [],
      ),
    ]) ?? [];
  /** The first day a file of this order is deleted. */
  const deletion = Math.min(
    ...(purchase?.groups.flatMap((group) =>
      group.placements.flatMap((placement) =>
        placement.currentAssetId && !placement.expired && placement.currentExpiresAt
          ? [Math.min(Date.parse(placement.currentExpiresAt), Date.parse(group.payloadExpiresAt))].filter(
              (time) => time > now,
            )
          : [],
      ),
    ) ?? []),
  );
  const lastDays = deletedSoon(deletion, now);
  const nextExpiry = Math.min(...retentionDeadlines.filter((deadline) => deadline > now));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(nextExpiry - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [nextExpiry, now]);
  // Release the generic route shell once this island can paint its own detail skeleton.
  useAdminPageReady(true);
  const denied = read.phase === 'denied';
  const [forbidden, setForbidden] = useState(false);
  const notFound = read.phase === 'missing';
  const current = useRef(0);
  const activeRead = useRef<AbortController | null>(null);
  const silentRead = useRef<AbortController | null>(null);
  const page = useRef<HTMLElementTagNameMap['s-page']>(null);
  const shown = useRef(read);
  shown.current = read;
  /** What is open on the page: windows, and uploads by their own mark. */
  const open = useRef(new Set<Element | symbol>());
  /** News that waits until everything is closed. */
  const waiting = useRef<PurchaseView | null>(null);
  const failedReads = useRef(0);
  function stopReading() {
    activeRead.current?.abort();
    activeRead.current = null;
  }
  function readFailed(request: number, status: number | undefined) {
    if (status === 401 || status === 403 || status === 404) waiting.current = null;
    dispatchRead({ type: 'read-started', request });
    dispatchRead({ type: 'read-failed', request, status, message: '' });
  }
  function acceptArtworkChange(result: PurchaseView) {
    stopReading();
    const value = keepKnownNames(result, waiting.current ?? shown.current.value);
    waiting.current = null;
    dispatchRead({ type: 'observation-replaced', request: ++current.current, value });
  }
  function deny(error: unknown): boolean {
    const status =
      error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
        ? error.status
        : undefined;
    if (status === 401 || status === 403) {
      stopReading();
      waiting.current = null;
      setForbidden(lacksOrderAccess(error));
      dispatchRead({
        type: 'access-revoked',
        request: ++current.current,
        status,
        message: '',
      });
      return true;
    }
    return false;
  }
  function somethingOpen() {
    for (const item of open.current) if (item instanceof Element && !item.isConnected) open.current.delete(item);
    return open.current.size > 0;
  }
  function showWaiting() {
    const value = waiting.current;
    if (!value || somethingOpen()) return;
    waiting.current = null;
    dispatchRead({ type: 'observation-replaced', request: ++current.current, value });
  }
  function holdNews() {
    const mark = Symbol('upload');
    open.current.add(mark);
    return () => {
      open.current.delete(mark);
      showWaiting();
    };
  }
  /** What to show after a read. An open window or upload keeps what it shows until it closes; a deletion never waits. */
  function settle(result: PurchaseView): PurchaseView {
    const before = shown.current.value;
    const next = keepKnownNames(result, waiting.current ?? before);
    failedReads.current = 0;
    waiting.current = null;
    if (!before) return next;
    // The first answer can come from a server from before the pixels; they alone are then news too.
    const measured = (order: PurchaseView) =>
      order.groups.some((group) => group.placements.some((item) => item.pixels));
    if (productionSheetIdentity(next) === productionSheetIdentity(before) && (measured(before) || !measured(next)))
      return before;
    if (!somethingOpen() || artworkRemoved(before, next)) return next;
    waiting.current = next;
    return before;
  }
  /** `silent` reads change nothing on the screen unless the order changed, access ended or the page stays behind. */
  async function load({ clear = false, silent = false } = {}) {
    stopReading();
    const controller = new AbortController();
    activeRead.current = controller;
    silentRead.current = silent ? controller : null;
    const generation = ++current.current;
    if (!silent) dispatchRead({ type: 'read-started', request: generation, clear });
    try {
      const value = PurchaseViewSchema.parse(
        await authenticatedJson(`${endpoint(purchaseId)}?pixels=1`, { signal: controller.signal }),
      );
      if (value.purchaseId !== purchaseId) throw new Error('Purchase identity changed');
      if (generation !== current.current || controller.signal.aborted) return;
      const next = settle(value);
      if (!silent) dispatchRead({ type: 'read-succeeded', request: generation, value: next });
      else if (next !== shown.current.value || shown.current.phase !== 'ready')
        dispatchRead({ type: 'observation-replaced', request: generation, value: next });
    } catch (error) {
      if (generation !== current.current || controller.signal.aborted) return;
      const status =
        error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
          ? error.status
          : undefined;
      setForbidden(lacksOrderAccess(error));
      if (!silent || [401, 403, 404].includes(status ?? 0) || ++failedReads.current >= FAILED_READS)
        readFailed(generation, status);
    } finally {
      if (activeRead.current === controller) activeRead.current = null;
    }
  }
  useEffect(() => {
    lastMissing.current = null;
    waiting.current = null;
    failedReads.current = 0;
    void load({ clear: true });
    return () => {
      current.current++;
      waiting.current = null;
      stopReading();
    };
  }, [purchaseId]);
  // The page's windows say when they open and close; their events don't bubble, so they are caught on the way down.
  useEffect(() => {
    const element = page.current;
    if (!element) return;
    const isWindow = (event: Event): event is Event & { target: Element } =>
      event.target instanceof Element && event.target.localName === 's-modal';
    const opened = (event: Event) => {
      if (isWindow(event)) open.current.add(event.target);
    };
    const closed = (event: Event) => {
      if (isWindow(event) && open.current.delete(event.target)) showWaiting();
    };
    element.addEventListener('show', opened, true);
    element.addEventListener('hide', closed, true);
    return () => {
      element.removeEventListener('show', opened, true);
      element.removeEventListener('hide', closed, true);
    };
  }, []);
  // Looks for news every minute, and at once when the merchant comes back. A hidden tab asks for nothing.
  const ended = denied || notFound;
  useEffect(() => {
    if (ended) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const look = async () => {
      clearTimeout(timer);
      if (document.hidden) return;
      if (!activeRead.current) await load({ silent: true });
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(() => void look(), NEWS_MS);
    };
    const visibility = () => {
      if (!document.hidden) return void look();
      clearTimeout(timer);
      if (activeRead.current && activeRead.current === silentRead.current) stopReading();
    };
    timer = setTimeout(() => void look(), NEWS_MS);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [purchaseId, ended]);
  const missingArtwork =
    purchase &&
    purchase.lines.length > 0 &&
    purchase.artworkState !== 'ARTWORK_LOCKED' &&
    !purchase.artworkEvents.some((event) => event.kind === 'LOCK')
      ? purchase.groups.flatMap((group) =>
          Date.parse(group.payloadExpiresAt) > Date.now() && !nothingToMake(group.variants)
            ? group.placements
                .filter(
                  (placement) =>
                    placement.expired ||
                    !placement.currentAssetId ||
                    !placement.currentExpiresAt ||
                    Date.parse(placement.currentExpiresAt) <= Date.now(),
                )
                .map((placement) => `${group.index}:${placement.id}`)
            : [],
        )
      : [];
  const exactMissingArtwork = formatExactCount(BigInt(missingArtwork.length), formatLocale);
  const missingArtworkLabel =
    exactMissingArtwork.kind === 'plural'
      ? t('orders:purchaseArtwork.warnings.missingArtwork', {
          count: exactMissingArtwork.count,
          formattedCount: exactMissingArtwork.formatted,
        })
      : t('orders:purchaseArtwork.warnings.missingArtworkExact', {
          formattedCount: exactMissingArtwork.formatted,
        });
  function jumpToMissingArtwork() {
    if (busy || !missingArtwork.length) return;
    const previous = lastMissing.current === null ? -1 : missingArtwork.indexOf(lastMissing.current);
    const target = missingArtwork[(previous + 1) % missingArtwork.length];
    if (!target) return;
    const jump = missingTargets.current.get(target);
    if (!jump) return;
    lastMissing.current = target;
    jump();
  }
  // An order edit that only removes items is a refund record of nothing in Shopify.
  const moneyRefunds = purchase?.refunds.filter((refund) => refund.amountMinor !== '0') ?? [];
  const shownArtworkStatus = purchase ? artworkStatus(purchase, Math.max(now, Date.now())) : null;
  // Erased design detail cannot produce sheets or originals, so those actions are not offered.
  const artworkUnavailable = shownArtworkStatus === 'unavailable';
  // Design detail that only expired while this page was open keeps its designs, each marked expired.
  const noDesigns = purchase && missingDesigns(purchase, Math.max(now, Date.now()));
  const shopifyOrderId = purchase?.orderId.match(/^gid:\/\/shopify\/Order\/([1-9][0-9]*)$/)?.[1];
  /** Lets a chosen file be attached after artwork was added to another placement meanwhile. */
  function latestVersion(group: PurchaseGroup, placement: PurchaseGroup['placements'][number]) {
    const now = waiting.current?.groups
      .find((item) => item.index === group.index)
      ?.placements.find((item) => item.id === placement.id);
    const version = purchase?.artworkVersion ?? 0;
    return waiting.current && now?.currentAssetId === placement.currentAssetId
      ? waiting.current.artworkVersion
      : version;
  }

  // The page title is the order, under an Orders breadcrumb. Until the order is read there is no name,
  // so the page is titled Orders with no breadcrumb rather than repeating it as "Orders / Orders".
  const orderTitle = purchase
    ? (purchase.orderName ??
      t('orders:order.reference', { orderNumber: purchase.orderId.slice(purchase.orderId.lastIndexOf('/') + 1) }))
    : null;

  return (
    <s-page ref={page} inlineSize="base" heading={orderTitle ?? t('orders:pageTitle')}>
      {orderTitle && (
        <s-link slot="breadcrumb-actions" href={ordersReturnPath(returnTo ?? null)}>
          {t('orders:pageTitle')}
        </s-link>
      )}
      {purchase && (
        <>
          {!artworkUnavailable && (
            <>
              <PurchaseProductionSheet
                purchase={purchase}
                disabled={busy || denied}
                deny={deny}
                triggerSlot="primary-action"
              />
              <ArtworkArchiveDownload
                purchases={[purchase]}
                disabled={busy || denied}
                deny={deny}
                triggerSlot="secondary-actions"
              />
            </>
          )}
          {shopifyOrderId && (
            <s-button
              slot="secondary-actions"
              variant="secondary"
              href={`shopify://admin/orders/${shopifyOrderId}`}
              target="_top"
            >
              {t('orders:purchaseArtwork.actions.viewInShopify')}
            </s-button>
          )}
        </>
      )}
      {denied && forbidden && (
        <s-section>
          <s-paragraph>{t('admin-shell:errors.orderAccess')}</s-paragraph>
        </s-section>
      )}
      {message && !(denied && forbidden) && (
        <s-banner
          tone={denied || !purchase ? 'critical' : 'info'}
          heading={
            denied
              ? t('orders:purchaseArtwork.badges.accessUnavailable')
              : !purchase
                ? t('orders:purchaseArtwork.badges.orderUnavailable')
                : undefined
          }
        >
          <div role="status" aria-live="polite">
            <s-paragraph>{message}</s-paragraph>
          </div>
          {!denied && !notFound && (
            <s-button slot="secondary-actions" onClick={() => void load()}>
              {t('orders:purchaseArtwork.actions.tryAgain')}
            </s-button>
          )}
        </s-banner>
      )}
      {!purchase && busy && (
        <>
          <PurchaseDetailSkeleton />
          <div slot="aside" class="purchase-detail-support">
            <PurchaseDetailAsideSkeleton />
          </div>
        </>
      )}
      {purchase && (
        <>
          <PurchaseItems purchase={purchase} aside />
          <div class="purchase-detail-primary">
            <s-stack gap="base">
              <div class="admin-record-id">
                <s-stack gap="small">
                  <s-stack direction="inline" gap="small" alignItems="center">
                    <s-heading fontSize="large-200">{orderTitle}</s-heading>
                    <PaymentStatusBadge status={purchase.financialStatus} />
                    {shownArtworkStatus && !nothingToMake(purchase.lines) && (
                      <ArtworkStatusBadge status={shownArtworkStatus} />
                    )}
                    {purchase.isTest === true && <s-badge>{t('orders:badges.test')}</s-badge>}
                    {purchase.cancelledAt && <s-badge>{t('orders:badges.cancelled')}</s-badge>}
                  </s-stack>
                  <s-text color="subdued" data-date-time={purchase.orderCreatedAt}>
                    {recordDate(purchase.orderCreatedAt)}
                  </s-text>
                  {Number.isFinite(deletion) && (
                    <s-text data-files-until {...(lastDays ? { tone: 'caution' } : { color: 'subdued' })}>
                      {t(
                        lastDays
                          ? 'orders:purchaseArtwork.design.filesDeleted'
                          : 'orders:purchaseArtwork.design.filesUntil',
                        { date: formatShopDay(formatLocale, new Date(deletion).toISOString(), purchase.timeZone) },
                      )}
                    </s-text>
                  )}
                </s-stack>
              </div>
              {purchase.cancelledAt && (
                <s-banner tone="warning" heading={t('orders:purchaseArtwork.warnings.orderCancelledHeading')}>
                  <s-paragraph>{t('orders:purchaseArtwork.warnings.orderCancelledBody')}</s-paragraph>
                </s-banner>
              )}
              {purchase.exceptions.length > 0 && (
                <s-banner tone="warning" heading={t('orders:purchaseArtwork.warnings.orderReviewHeading')}>
                  <s-paragraph>{t('orders:purchaseArtwork.warnings.orderReviewBody')}</s-paragraph>
                </s-banner>
              )}
              {purchase.orderEditedAt && !purchase.cancelledAt && !artworkUnavailable && (
                <s-banner
                  tone="info"
                  heading={t('orders:purchaseArtwork.warnings.orderEditedHeading', {
                    date: formatShopDay(formatLocale, purchase.orderEditedAt, purchase.timeZone),
                  })}
                >
                  <s-paragraph>{t('orders:purchaseArtwork.warnings.orderEditedBody')}</s-paragraph>
                </s-banner>
              )}
              {quantitiesOutdated(purchase) && !artworkUnavailable && (
                <s-banner tone="warning" heading={t('orders:purchaseArtwork.warnings.orderUnreadHeading')}>
                  <s-button slot="secondary-actions" disabled={busy} onClick={() => void load()}>
                    {t('orders:purchaseArtwork.actions.tryAgain')}
                  </s-button>
                </s-banner>
              )}
              {purchase.priceDiffers && (
                <s-banner tone="warning">{t('orders:purchaseArtwork.warnings.priceDiffers')}</s-banner>
              )}
              <s-stack gap="base">
                {missingArtwork.length > 0 && (
                  <s-banner tone="warning" heading={t('orders:purchaseArtwork.warnings.artworkNeededHeading')}>
                    <s-paragraph>{missingArtworkLabel}</s-paragraph>
                    <s-button slot="secondary-actions" disabled={busy} onClick={jumpToMissingArtwork}>
                      {t('orders:purchaseArtwork.actions.jumpToMissingArtwork')}
                    </s-button>
                  </s-banner>
                )}
                <CustomerArtworkShareLink
                  key={`${purchase.purchaseId}:${purchase.artworkVersion}`}
                  purchase={purchase}
                  disabled={busy}
                  deny={deny}
                />
                {noDesigns ? (
                  <s-section>
                    <s-paragraph>{t(`orders:purchaseArtwork.verification.${noDesigns}`)}</s-paragraph>
                  </s-section>
                ) : (
                  <>
                    {purchase.artworkState === 'ERASED' && purchase.groups.length > 0 && (
                      <s-banner tone="warning">
                        {purchase.artworkEvents.some((event) => event.kind === 'LOCK')
                          ? t('orders:purchaseArtwork.artworkState.currentUnavailableLocked')
                          : t('orders:purchaseArtwork.artworkState.currentUnavailableReplace')}
                      </s-banner>
                    )}
                    {purchase.groups.map((group) => {
                      const line = purchase.lines.find(
                        (item) =>
                          item.productId === group.productId &&
                          group.variants.some((variant) => variant.variantId === item.variantId),
                      );
                      const title = line?.title ?? t('orders:purchaseArtwork.design.productUnavailable');
                      const designs = purchase.groups.filter((candidate) => candidate.productId === group.productId);
                      const design = designs.findIndex((candidate) => candidate.index === group.index) + 1;
                      const formattedDesign = new Intl.NumberFormat(formatLocale).format(design);
                      return (
                        <section
                          key={group.index}
                          aria-label={
                            designs.length > 1
                              ? t('orders:purchaseArtwork.design.ariaLabel', {
                                  productName: title,
                                  formattedNumber: formattedDesign,
                                })
                              : t('orders:purchaseArtwork.design.customization', { productName: title })
                          }
                          class="purchase-design"
                        >
                          <s-section>
                            <s-stack gap="base">
                              <s-grid gridTemplateColumns="auto minmax(0, 1fr)" gap="small" alignItems="start">
                                {line && <PurchasedItemImage groups={[group]} line={line} />}
                                <s-query-container>
                                  <s-grid
                                    gridTemplateColumns="@container (inline-size > 420px) 1fr auto, 1fr"
                                    gap="small"
                                    alignItems="start"
                                  >
                                    <s-stack gap="small-300">
                                      <s-heading>
                                        {designs.length > 1
                                          ? t('orders:purchaseArtwork.design.heading', {
                                              productName: title,
                                              formattedNumber: formattedDesign,
                                            })
                                          : title}
                                      </s-heading>
                                      <PurchaseVariants
                                        group={group}
                                        lines={purchase.lines}
                                        outdated={quantitiesOutdated(purchase)}
                                      />
                                      {nothingToMake(group.variants) && (
                                        <s-stack direction="inline">
                                          <s-badge tone="warning">{t('orders:items.nothingToMake')}</s-badge>
                                        </s-stack>
                                      )}
                                    </s-stack>

                                    <PurchaseDesignPreview
                                      key={`${purchase.purchaseId}:${purchase.artworkVersion}:${group.index}`}
                                      purchaseId={purchase.purchaseId}
                                      group={group}
                                      lines={purchase.lines}
                                      deny={deny}
                                      disabled={busy || denied}
                                    />
                                  </s-grid>
                                </s-query-container>
                              </s-grid>
                              {group.placements.length === 0 && (
                                <s-banner
                                  tone="warning"
                                  heading={t('orders:purchaseArtwork.design.noPlacementsHeading')}
                                >
                                  {t('orders:purchaseArtwork.verification.placementDetailsMissing')}
                                </s-banner>
                              )}
                              {group.placements.map((placement) => (
                                <Placement
                                  key={placement.id}
                                  purchase={purchase}
                                  group={group}
                                  placement={placement}
                                  changed={acceptArtworkChange}
                                  deny={deny}
                                  disabled={busy || denied}
                                  holdNews={holdNews}
                                  latestVersion={() => latestVersion(group, placement)}
                                  onConflict={() => void load({ silent: true })}
                                  onJumpTarget={
                                    missingArtwork.includes(`${group.index}:${placement.id}`)
                                      ? (target) => {
                                          const key = `${group.index}:${placement.id}`;
                                          if (target) missingTargets.current.set(key, target);
                                          else missingTargets.current.delete(key);
                                        }
                                      : undefined
                                  }
                                />
                              ))}
                            </s-stack>
                          </s-section>
                        </section>
                      );
                    })}
                  </>
                )}
              </s-stack>
              <PurchaseArtworkHistory purchase={purchase} timeZone={purchase.timeZone} deny={deny} />
            </s-stack>
          </div>
          <div slot="aside" class="purchase-detail-support">
            <s-section heading={t('orders:purchaseArtwork.payment.heading')}>
              <s-badge slot="graphic" icon="receipt" size="large" />
              <PaymentStatusBadge status={purchase.financialStatus} slot="supplemental" />
              <s-box padding="base">
                <div class="admin-record-id">
                  <s-stack gap="base">
                    {chargedRows(purchase.charged).map(([name, amount, less]) => (
                      <s-grid key={name} gridTemplateColumns="minmax(0, 1fr) minmax(0, 1fr)" gap="base">
                        <s-text>{t(`orders:purchaseArtwork.payment.${name}`)}</s-text>
                        <s-stack alignItems="end">
                          <s-text>
                            {less && '−'}
                            {localizedPurchaseMoney(amount, purchase.exponent, purchase.currency, formatLocale)}
                          </s-text>
                        </s-stack>
                      </s-grid>
                    ))}
                    <s-grid gridTemplateColumns="minmax(0, 1fr) minmax(0, 1fr)" gap="base">
                      <s-text type="strong">{t('orders:purchaseArtwork.payment.originalTotal')}</s-text>
                      <s-stack alignItems="end">
                        <s-text type="strong">
                          {localizedPurchaseMoney(
                            purchase.originalTotalMinor,
                            purchase.exponent,
                            purchase.currency,
                            formatLocale,
                          )}
                        </s-text>
                      </s-stack>
                    </s-grid>
                    <s-divider />
                    <s-grid gridTemplateColumns="minmax(0, 1fr) minmax(0, 1fr)" gap="base">
                      <s-text>{t('orders:purchaseArtwork.payment.firstFullyPaid')}</s-text>
                      <s-stack alignItems="end">
                        <s-text>
                          {purchase.firstPaidAt
                            ? recordDate(purchase.firstPaidAt)
                            : t('orders:purchaseArtwork.payment.notRecorded')}
                        </s-text>
                      </s-stack>
                    </s-grid>
                    {moneyRefunds.length > 0 && (
                      <>
                        <s-divider />
                        <s-heading>{t('orders:purchaseArtwork.payment.refundRecords')}</s-heading>
                        <s-paragraph color="subdued">{t('orders:purchaseArtwork.payment.settlementNote')}</s-paragraph>
                        {moneyRefunds.map((refund) => (
                          <s-stack gap="small" key={refund.refundId}>
                            <s-grid gridTemplateColumns="minmax(0, 1fr) minmax(0, 1.5fr)" gap="base">
                              <s-text data-date-time={refund.occurredAt}>{recordDate(refund.occurredAt)}</s-text>
                              <s-text>
                                {localizedPurchaseMoney(
                                  refund.amountMinor,
                                  purchase.exponent,
                                  refund.currency,
                                  formatLocale,
                                )}
                              </s-text>
                            </s-grid>
                            {refund.lines.length > 0 && (
                              <AdminDisclosure label={t('orders:purchaseArtwork.payment.refundDetails')}>
                                <s-stack gap="small">
                                  {refund.lines.map((line) => (
                                    <s-text key={line.lineId}>
                                      {t('orders:purchaseArtwork.payment.refundLine', {
                                        itemName:
                                          purchase.lines.find((item) => item.orderLineId === line.lineId)?.title ??
                                          t('orders:purchaseArtwork.payment.purchasedItem'),
                                        formattedQuantity: formatExactCount(BigInt(line.quantity), formatLocale)
                                          .formatted,
                                        amount: localizedPurchaseMoney(
                                          line.amountMinor,
                                          purchase.exponent,
                                          refund.currency,
                                          formatLocale,
                                        ),
                                      })}
                                    </s-text>
                                  ))}
                                </s-stack>
                              </AdminDisclosure>
                            )}
                          </s-stack>
                        ))}
                      </>
                    )}
                  </s-stack>
                </div>
              </s-box>
            </s-section>
          </div>
        </>
      )}
    </s-page>
  );
}

export default withAdminLocale(PurchaseArtwork);
