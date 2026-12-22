/** Selected staged copy dialog; persistence and catalog ownership are supplied by its host. */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { readablePrice } from '../methods/method-workflow-prices.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { productNumber } from '../shared/product-number.ts';
import PlacementCopyDestinations from './placement-copy-destinations.tsx';
import {
  type CopyPlacementSetupError,
  type CopyPlacementSetupSummary,
  copyPlacementSetup,
} from './placement-setup-copy.mts';
import PlacementSetupCopyReview from './placement-setup-copy-review.tsx';
import {
  type PlacementProduct,
  placementProductSchema,
  validatePlacementProduct,
} from './placement-workflow-model.mts';

const reportPrefix = 'insignia-placement-copy-report-v1:';

type CopyStatus = 'copied' | 'failed' | 'blocked' | 'already-configured' | 'unavailable';
type PreflightStatus = Extract<CopyStatus, 'blocked' | 'already-configured' | 'unavailable'>;
type CopyResultReason =
  | CopyPlacementSetupError
  | 'product-unavailable'
  | 'target-state-unavailable'
  | 'blocked-by-another-target'
  | 'retry-after-review'
  | 'storage-write-failed'
  | 'copy-unexpected-failure'
  | 'copied';
type LocalErrorCode = 'source-changed' | 'choose-target' | 'review-targets';
type CopyCountKind = 'product' | 'setup' | 'view' | 'placement';
type AdminTranslator = ReturnType<typeof useAdminLocale>['t'];

interface CopyPreflightBlocker {
  id: string;
  product: PlacementProduct | undefined;
  status: PreflightStatus;
  reason: CopyResultReason;
}

interface PlacementSetupCopyTargetResult {
  targetId: string;
  title: string;
  status: CopyStatus;
  reason: CopyResultReason;
  summary?: CopyPlacementSetupSummary;
}

export interface PlacementSetupCopyReport {
  version: 2;
  example: string;
  sourceId: string;
  sourceTitle: string;
  sourceKind: 'current' | 'saved';
  /** Identifies the original source snapshot without storing another full product. */
  sourceSignature?: string;
  selectedViewIds: string[];
  includeMethods: boolean;
  includeProductPrices: boolean;
  results: PlacementSetupCopyTargetResult[];
}

interface PlacementSetupCopyIntent {
  sourceSignature: string;
  selectedViewIds: string[];
  includeMethods: boolean;
  includePrices: boolean;
}
type PlacementSetupCopyReadiness = 'ready' | 'configured' | 'unavailable';
export type PlacementSetupCopyDiscovery = Pick<PlacementProduct, 'id' | 'title' | 'images'> & {
  configured: boolean | null;
};
export interface PlacementProductSnapshot {
  id: string;
  product: PlacementProduct | null;
}
export interface PlacementSetupCopyPorts {
  /** Tenant/installation scope for transient operation reports; null until authorized load. */
  scope(): string | null;
  reportStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  loadCatalog(signal: AbortSignal): Promise<PlacementSetupCopyDiscovery[]>;
  hydrate(ids: readonly string[], signal: AbortSignal): Promise<PlacementProductSnapshot[]>;
  inspect(product: PlacementProduct): { product: PlacementProduct; readiness: PlacementSetupCopyReadiness };
  save(product: PlacementProduct, intent: PlacementSetupCopyIntent): Promise<void>;
}
const unavailablePorts: PlacementSetupCopyPorts = {
  scope: () => null,
  reportStorage: null,
  loadCatalog: async () => {
    throw new Error('Copy setup service unavailable');
  },
  hydrate: async () => {
    throw new Error('Copy setup service unavailable');
  },
  inspect: (product) => ({ product, readiness: 'unavailable' }),
  save: async () => {
    throw new Error('Copy setup service unavailable');
  },
};

export interface PlacementSetupCopyDialogProps {
  ports?: PlacementSetupCopyPorts;
  /** The editor's current valid snapshot. It takes precedence over a saved draft. */
  source?: PlacementProduct;
  /** When supplied, these overview-selected products are the complete target set. */
  targetIds?: string[];
  onClose(): void;
  /** Holds the dialog's own close while it is shown; it refuses during a copy. */
  requestClose?: { current: (() => void) | null };
  onComplete?(report: PlacementSetupCopyReport): void;
}

function isIncompleteDraftIssue(key: string): boolean {
  return (
    key === 'views' ||
    key.endsWith('.placements') ||
    key.endsWith('.methods') ||
    key.endsWith('.sizes') ||
    // Older drafts can retain dimensions that no longer have an editor.
    // Ignore those legacy values here, just as save validation does.
    key.endsWith('.widthCm') ||
    key.endsWith('.heightCm') ||
    key.endsWith('.unavailable')
  );
}

/** Incomplete drafts are copyable; invalid entered values and malformed schemas are not. */
function isCopyableSource(product: PlacementProduct): boolean {
  if (!placementProductSchema.safeParse(product).success || product.views.length === 0) return false;
  const methodIds = new Set(product.methods.map((method) => method.id));
  if (methodIds.size !== product.methods.length) return false;
  if (product.views.some((view) => view.placements.some((area) => area.methodIds.some((id) => !methodIds.has(id)))))
    return false;
  return Object.keys(validatePlacementProduct(product, readablePrice)).every(isIncompleteDraftIssue);
}

function makeReportKey(example: string): string {
  return `${reportPrefix}${example}`;
}

function readCopyReport(
  example: string,
  storage: PlacementSetupCopyPorts['reportStorage'],
): PlacementSetupCopyReport | null {
  try {
    const raw = storage?.getItem(makeReportKey(example));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    const report = value;
    if (
      (report.version !== 1 && report.version !== 2) ||
      report.example !== example ||
      typeof report.sourceId !== 'string' ||
      typeof report.sourceTitle !== 'string' ||
      (report.sourceKind !== 'current' && report.sourceKind !== 'saved') ||
      (report.sourceSignature !== undefined &&
        (typeof report.sourceSignature !== 'string' || !/^[a-f0-9]{64}$/.test(report.sourceSignature))) ||
      !Array.isArray(report.selectedViewIds) ||
      !report.selectedViewIds.every((id) => typeof id === 'string') ||
      typeof report.includeMethods !== 'boolean' ||
      typeof report.includeProductPrices !== 'boolean' ||
      !Array.isArray(report.results) ||
      !report.results.every((result) => isCopyTargetResult(result, report.version === 1))
    )
      return null;

    const results: PlacementSetupCopyTargetResult[] = [];
    for (const value of report.results) {
      if (
        !isRecord(value) ||
        !isCopyStatus(value.status) ||
        typeof value.targetId !== 'string' ||
        typeof value.title !== 'string'
      )
        return null;
      const reason = isCopyResultReason(value.reason)
        ? value.reason
        : report.version === 1 && typeof value.message === 'string'
          ? legacyResultReason(value.status)
          : null;
      if (!reason) return null;
      let summary: CopyPlacementSetupSummary | undefined;
      if (value.summary !== undefined) {
        if (
          !isRecord(value.summary) ||
          typeof value.summary.views !== 'number' ||
          !Number.isFinite(value.summary.views) ||
          typeof value.summary.placements !== 'number' ||
          !Number.isFinite(value.summary.placements) ||
          typeof value.summary.methods !== 'number' ||
          !Number.isFinite(value.summary.methods) ||
          typeof value.summary.prices !== 'number' ||
          !Number.isFinite(value.summary.prices)
        )
          return null;
        summary = {
          views: value.summary.views,
          placements: value.summary.placements,
          methods: value.summary.methods,
          prices: value.summary.prices,
        };
      }
      results.push({
        targetId: value.targetId,
        title: value.title,
        status: value.status,
        reason,
        ...(summary ? { summary } : {}),
      });
    }

    return {
      version: 2,
      example,
      sourceId: report.sourceId,
      sourceTitle: report.sourceTitle,
      sourceKind: report.sourceKind,
      ...(typeof report.sourceSignature === 'string' ? { sourceSignature: report.sourceSignature } : {}),
      selectedViewIds: report.selectedViewIds,
      includeMethods: report.includeMethods,
      includeProductPrices: report.includeProductPrices,
      results,
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isCopyStatus(value: unknown): value is CopyStatus {
  return (
    value === 'copied' ||
    value === 'failed' ||
    value === 'blocked' ||
    value === 'already-configured' ||
    value === 'unavailable'
  );
}

function isCopyResultReason(value: unknown): value is CopyResultReason {
  return (
    value === 'same-product' ||
    value === 'target-has-views' ||
    value === 'no-source-views' ||
    value === 'no-views-selected' ||
    value === 'unknown-source-view' ||
    value === 'duplicate-source-method' ||
    value === 'duplicate-target-method' ||
    value === 'missing-source-method' ||
    value === 'id-collision' ||
    value === 'product-unavailable' ||
    value === 'target-state-unavailable' ||
    value === 'blocked-by-another-target' ||
    value === 'retry-after-review' ||
    value === 'storage-write-failed' ||
    value === 'copy-unexpected-failure' ||
    value === 'copied'
  );
}

function isCopyTargetResult(value: unknown, legacy: boolean): boolean {
  if (
    !isRecord(value) ||
    typeof value.targetId !== 'string' ||
    typeof value.title !== 'string' ||
    !isCopyStatus(value.status)
  )
    return false;
  if (isCopyResultReason(value.reason) || (legacy && typeof value.message === 'string')) return true;
  return false;
}

function legacyResultReason(status: CopyStatus): CopyResultReason {
  switch (status) {
    case 'copied':
      return 'copied';
    case 'failed':
      return 'copy-unexpected-failure';
    case 'blocked':
      return 'blocked-by-another-target';
    case 'already-configured':
      return 'target-has-views';
    case 'unavailable':
      return 'product-unavailable';
  }
}

function statusLabel(status: CopyStatus, t: AdminTranslator): string {
  switch (status) {
    case 'copied':
      return t('editor:placementSetupCopyDialog.status.copied');
    case 'failed':
      return t('editor:placementSetupCopyDialog.status.failed');
    case 'blocked':
      return t('editor:placementSetupCopyDialog.status.blocked');
    case 'already-configured':
      return t('editor:placementSetupCopyDialog.status.alreadyConfigured');
    case 'unavailable':
      return t('editor:placementSetupCopyDialog.status.unavailable');
  }
}

function resultMessage(reason: CopyResultReason, t: AdminTranslator): string {
  switch (reason) {
    case 'same-product':
      return t('editor:placementSetupCopyDialog.results.sameProduct');
    case 'target-has-views':
      return t('editor:placementSetupCopyDialog.results.targetAlreadyConfigured');
    case 'no-source-views':
      return t('editor:placementSetupCopyDialog.errors.copyReason_noSourceViews');
    case 'no-views-selected':
      return t('editor:placementSetupCopyDialog.errors.copyReason_noViewsSelected');
    case 'unknown-source-view':
      return t('editor:placementSetupCopyDialog.errors.copyReason_unknownSourceView');
    case 'duplicate-source-method':
      return t('editor:placementSetupCopyDialog.errors.copyReason_duplicateSourceMethod');
    case 'duplicate-target-method':
      return t('editor:placementSetupCopyDialog.errors.copyReason_duplicateTargetMethod');
    case 'missing-source-method':
      return t('editor:placementSetupCopyDialog.errors.copyReason_missingSourceMethod');
    case 'id-collision':
      return t('editor:placementSetupCopyDialog.errors.copyReason_idCollision');
    case 'product-unavailable':
      return t('editor:placementSetupCopyDialog.results.productUnavailable');
    case 'target-state-unavailable':
      return t('editor:placementSetupCopyDialog.results.targetStateCouldNotBeChecked');
    case 'blocked-by-another-target':
      return t('editor:placementSetupCopyDialog.results.noTargetsCopied');
    case 'retry-after-review':
      return t('editor:placementSetupCopyDialog.results.retryAfterReview');
    case 'storage-write-failed':
      return t('editor:placementSetupCopyDialog.results.draftStorageFailed');
    case 'copy-unexpected-failure':
      return t('editor:placementSetupCopyDialog.results.unexpectedCopyFailure');
    case 'copied':
      return t('editor:placementSetupCopyDialog.results.copiedMessage');
  }
}

function statusTone(status: CopyStatus): 'success' | 'critical' | 'warning' {
  if (status === 'copied') return 'success';
  if (status === 'failed') return 'critical';
  return 'warning';
}

function countLabel(count: number, kind: CopyCountKind, t: AdminTranslator, locale: string): string {
  const params = { count, formattedCount: new Intl.NumberFormat(locale).format(count) };
  switch (kind) {
    case 'product':
      return t('editor:placementSetupCopyDialog.counts.product', params);
    case 'setup':
      return t('editor:placementSetupCopyDialog.counts.setup', params);
    case 'view':
      return t('editor:placementSetupCopyDialog.counts.view', params);
    case 'placement':
      return t('editor:placementSetupCopyDialog.counts.placement', params);
  }
}

function saveCopyReport(report: PlacementSetupCopyReport, storage: PlacementSetupCopyPorts['reportStorage']): boolean {
  try {
    storage?.setItem(makeReportKey(report.example), JSON.stringify(report));
    return !!storage;
  } catch {
    return false;
  }
}

function productEditorHref(productId: string): string {
  const prefix = 'gid://shopify/Product/';
  const numericId = productId.startsWith(prefix) ? productId.slice(prefix.length) : '';
  return numericId ? `/admin/products/${encodeURIComponent(numericId)}/config` : '/admin/products';
}

export default function PlacementSetupCopyDialog({
  ports: providedPorts,
  source,
  targetIds,
  onClose,
  requestClose,
  onComplete,
}: PlacementSetupCopyDialogProps) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const ports = providedPorts ?? unavailablePorts;
  const example = ports.scope() ?? 'unavailable';
  const [catalog, setCatalog] = useState<PlacementSetupCopyDiscovery[]>([]);
  const [snapshots, setSnapshots] = useState<PlacementProduct[]>([]);
  const [hydrating, setHydrating] = useState(false);
  const [hydrationError, setHydrationError] = useState(false);
  const retireHydration = useRef<(() => void) | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [stage, setStage] = useState<'choose' | 'review'>('choose');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [chooserPage, setChooserPage] = useState(0);
  const [sourceId, setSourceId] = useState(source?.id ?? '');
  const initializedSource = useRef<string | null>(source?.id ?? null);
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>(() => [...new Set(targetIds ?? [])]);
  const [selectedViewIds, setSelectedViewIds] = useState<string[]>(() => source?.views.map((view) => view.id) ?? []);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [includeProductPrices, setIncludeProductPrices] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<PlacementSetupCopyReport | null>(null);
  const [resumableReport, setResumableReport] = useState<PlacementSetupCopyReport | null>(() =>
    ports.scope() ? readCopyReport(example, ports.reportStorage) : null,
  );
  const [resumedReport, setResumedReport] = useState(false);
  const [reportStorageFailed, setReportStorageFailed] = useState(false);
  const [localError, setLocalError] = useState<LocalErrorCode | null>(null);
  const [sourceProof, setSourceProof] = useState<{ data: string; signature: string; failed: boolean } | null>(null);
  const fixedTargets = targetIds !== undefined;
  const targetIdsKey = targetIds?.join('\u0000') ?? '';
  const modalId = useRef('');
  if (!modalId.current) modalId.current = `insignia-copy-dialog-${crypto.randomUUID()}`;
  const modal = useRef<HTMLElementTagNameMap['s-modal']>(null);
  const stageRoot = useRef<HTMLElement>(null);
  const active = useRef(true);
  const opening = useRef(true);
  const dismissalRequested = useRef(false);
  const closed = useRef(false);
  const previousFocus = useRef(document.activeElement);

  useLayoutEffect(() => {
    const element = modal.current;
    element?.showOverlay();
    return () => {
      active.current = false;
      element?.hideOverlay();
      requestAnimationFrame(() => {
        const target = previousFocus.current;
        if (
          target instanceof HTMLElement &&
          target.isConnected &&
          !target.closest('[inert], [hidden], [aria-hidden="true"]')
        )
          target.focus({ preventScroll: true });
      });
    };
  }, []);

  useLayoutEffect(() => {
    if (loading) return;
    const frame = requestAnimationFrame(() => {
      stageRoot.current?.focus({ preventScroll: true });
      stageRoot.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [stage, loading]);

  useEffect(() => setChooserPage(0), [query, selectedOnly]);

  useEffect(() => {
    if (!busy) return;
    // Leaving stops the copy after the product being written; the browser asks first.
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [busy]);

  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setLoading(true);
    setLoadError(false);
    const timeout = setTimeout(() => controller.abort(), 10_000);
    void ports
      .loadCatalog(controller.signal)
      .then((products) => {
        if (current) {
          setCatalog(products);
          const scope = ports.scope();
          if (scope) setResumableReport(readCopyReport(scope, ports.reportStorage));
        }
      })
      .catch(() => {
        if (current) setLoadError(true);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [loadAttempt]);

  useEffect(() => {
    setSourceId(source?.id ?? '');
    initializedSource.current = source?.id ?? null;
    setSelectedViewIds(source?.views.map((view) => view.id) ?? []);
    setReport(null);
    setResumedReport(false);
  }, [source?.id]);

  useEffect(() => {
    if (fixedTargets) {
      const next = [...new Set(targetIds)];
      setSelectedTargetIds((current) =>
        current.length === next.length && current.every((id, index) => id === next[index]) ? current : next,
      );
      setReport(null);
      setResumedReport(false);
    }
  }, [fixedTargets, targetIdsKey]);

  useEffect(() => {
    if (stage !== 'review' || loading || loadError) return;
    const controller = new AbortController();
    let current = true;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    setHydrating(true);
    setHydrationError(false);
    setSnapshots([]);
    const retire = () => {
      current = false;
      clearTimeout(timeout);
      controller.abort();
    };
    retireHydration.current = retire;
    void ports
      .hydrate([...selectedTargetIds, ...(!source && sourceId ? [sourceId] : [])], controller.signal)
      .then((results) => {
        if (!current || controller.signal.aborted) return;
        const products = results.flatMap((result) =>
          result.product ? [placementProductSchema.parse(result.product)] : [],
        );
        setSnapshots(products);
        if (!source) {
          const saved = products.find((product) => product.id === sourceId);
          const inspected = saved ? ports.inspect(saved) : null;
          if (!inspected || inspected.readiness === 'unavailable' || !isCopyableSource(inspected.product)) {
            setHydrationError(true);
          } else if (initializedSource.current !== sourceId) {
            initializedSource.current = sourceId;
            setSelectedViewIds(inspected.product.views.map((view) => view.id));
          }
        }
      })
      .catch(() => {
        if (current) setHydrationError(true);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (current) setHydrating(false);
      });
    return () => {
      retire();
      if (retireHydration.current === retire) retireHydration.current = null;
    };
  }, [stage, loading, loadAttempt, sourceId, selectedTargetIds.join('\u0000')]);

  const savedSources = catalog.filter((product) => product.configured !== false);
  const savedSource = snapshots.find((product) => product.id === sourceId);
  const inspectedSource = savedSource ? ports.inspect(savedSource) : null;
  const activeSource = source ?? (inspectedSource?.readiness !== 'unavailable' ? inspectedSource?.product : undefined);
  const sourceValid = !!activeSource && isCopyableSource(activeSource);
  const sourceData = useMemo(
    () => (sourceValid && activeSource ? JSON.stringify(placementProductSchema.parse(activeSource)) : ''),
    [activeSource, sourceValid],
  );
  const sourceSignature = sourceProof?.data === sourceData ? sourceProof.signature : '';
  const sourceProofFailed = sourceProof?.data === sourceData && sourceProof.failed;

  useEffect(() => {
    if (!sourceData) return;
    let cancelled = false;
    void crypto.subtle.digest('SHA-256', new TextEncoder().encode(sourceData)).then(
      (digest) => {
        if (cancelled) return;
        const signature = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
        setSourceProof({ data: sourceData, signature, failed: false });
      },
      () => {
        if (!cancelled) setSourceProof({ data: sourceData, signature: '', failed: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sourceData]);
  const targetProducts = useMemo(
    () => snapshots.map((product) => ports.inspect(product).product),
    [snapshots, catalogRevision, example],
  );
  const targetById = useMemo(() => new Map(targetProducts.map((product) => [product.id, product])), [targetProducts]);
  const duplicateTitles = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const { title } of catalog) {
      if (seen.has(title)) duplicates.add(title);
      seen.add(title);
    }
    return duplicates;
  }, [catalog]);
  function productLabel(id: string, title: string) {
    if (!duplicateTitles.has(title)) return title;
    const number = productNumber(id);
    return `${title} · ${number ? `#${number}` : id}`;
  }
  const sourceOptions = savedSources;
  const visibleTargets = useMemo(
    () =>
      (fixedTargets ? catalog.filter((product) => selectedTargetIds.includes(product.id)) : catalog)
        .filter((product) => fixedTargets || product.id !== activeSource?.id)
        .filter((product) => !selectedOnly || selectedTargetIds.includes(product.id))
        .filter((product) =>
          product.title.toLocaleLowerCase(formatLocale).includes(query.trim().toLocaleLowerCase(formatLocale)),
        ),
    [activeSource?.id, fixedTargets, formatLocale, query, selectedOnly, selectedTargetIds, catalog],
  );
  const visibleSources = sourceOptions.filter((product) =>
    product.title.toLocaleLowerCase(formatLocale).includes(query.trim().toLocaleLowerCase(formatLocale)),
  );
  const chooserItems = source ? visibleTargets : visibleSources;
  const pageCount = Math.max(1, Math.ceil(chooserItems.length / 25));
  const currentPage = Math.min(chooserPage, pageCount - 1);
  const pageItems = chooserItems.slice(currentPage * 25, (currentPage + 1) * 25);
  const chosenViews = activeSource?.views.filter((view) => selectedViewIds.includes(view.id)) ?? [];
  const showResultsOnly = report !== null;
  const preflightBlockers: { targetId: string; reason: CopyResultReason }[] = selectedTargetIds.flatMap(
    (id): { targetId: string; reason: CopyResultReason }[] => {
      if (!activeSource) return [];
      if (id === activeSource.id) return [{ targetId: id, reason: 'same-product' as const }];
      const target = targetById.get(id);
      if (!target) return [{ targetId: id, reason: 'product-unavailable' as const }];
      const readiness = ports.inspect(target).readiness;
      if (readiness === 'configured') return [{ targetId: id, reason: 'target-has-views' as const }];
      if (readiness === 'unavailable') return [{ targetId: id, reason: 'target-state-unavailable' as const }];
      return [];
    },
  );
  const canCopy =
    !loading &&
    !hydrating &&
    !loadError &&
    !hydrationError &&
    !busy &&
    sourceValid &&
    sourceSignature.length > 0 &&
    chosenViews.length > 0 &&
    selectedTargetIds.length > 0 &&
    preflightBlockers.length === 0;

  function closeOnce() {
    if (!active.current || closed.current || busy) return;
    closed.current = true;
    onClose();
  }

  function close() {
    if (busy) return;
    dismissalRequested.current = true;
    modal.current?.hideOverlay();
    if (!opening.current) closeOnce();
  }
  if (requestClose) requestClose.current = close;

  function toggleTarget(id: string, checked: boolean) {
    setSelectedTargetIds((current) =>
      checked ? (current.includes(id) ? current : [...current, id]) : current.filter((item) => item !== id),
    );
  }

  function chooseSource(product: PlacementSetupCopyDiscovery) {
    if (selectedTargetIds.includes(product.id)) return;
    if (sourceId !== product.id) {
      initializedSource.current = null;
      setSelectedViewIds([]);
      setIncludeProductPrices(false);
    }
    setSourceId(product.id);
    setReport(null);
    setResumableReport(null);
    setResumedReport(false);
    setReportStorageFailed(false);
    setLocalError(null);
    setHydrating(true);
    setSnapshots([]);
    setStage('review');
  }

  function backToChooser() {
    if (busy) return;
    retireHydration.current?.();
    retireHydration.current = null;
    setHydrating(false);
    setHydrationError(false);
    setStage('choose');
    setLocalError(null);
  }

  async function copyTo(targetSelection: readonly string[], retry = false) {
    const copyViewIds = retry && report ? report.selectedViewIds : selectedViewIds;
    const copyMethods = retry && report ? report.includeMethods : true;
    const copyPrices = retry && report ? report.includeProductPrices : includeProductPrices;
    if (busy || !activeSource || !sourceValid || !copyViewIds.length) return;
    if (!sourceSignature || (retry && report?.sourceSignature !== sourceSignature)) {
      setLocalError('source-changed');
      return;
    }
    if (!targetSelection.length) {
      setLocalError('choose-target');
      return;
    }
    const currentTargetById = new Map(
      snapshots.map((product) => [product.id, ports.inspect(product).product] as const),
    );
    const targets = targetSelection.map((id) => ({ id, product: currentTargetById.get(id) }));
    const blockers: CopyPreflightBlocker[] = [];
    for (const { id, product } of targets) {
      if (id === activeSource.id) blockers.push({ id, product, status: 'blocked', reason: 'same-product' });
      else if (!product) blockers.push({ id, product, status: 'unavailable', reason: 'product-unavailable' });
      else {
        const readiness = ports.inspect(product).readiness;
        if (readiness === 'configured')
          blockers.push({ id, product, status: 'already-configured', reason: 'target-has-views' });
        else if (readiness === 'unavailable')
          blockers.push({ id, product, status: 'unavailable', reason: 'target-state-unavailable' });
      }
    }
    if (blockers.length) {
      const results: PlacementSetupCopyTargetResult[] =
        retry && report?.sourceId === activeSource.id ? [...report.results] : [];
      for (const { id, product } of targets) {
        const blocker = blockers.find((item) => item.id === id);
        const result: PlacementSetupCopyTargetResult = blocker
          ? {
              targetId: id,
              title: product?.title ?? id,
              status: blocker.status,
              reason: blocker.reason,
            }
          : {
              targetId: id,
              title: product?.title ?? id,
              status: retry ? 'failed' : 'blocked',
              reason: retry ? 'retry-after-review' : 'blocked-by-another-target',
            };
        const existing = results.findIndex((item) => item.targetId === id);
        if (existing < 0) results.push(result);
        else results[existing] = result;
      }
      const next: PlacementSetupCopyReport = {
        version: 2,
        example,
        sourceId: activeSource.id,
        sourceTitle: activeSource.title,
        sourceKind: source ? 'current' : 'saved',
        sourceSignature,
        selectedViewIds: [...copyViewIds],
        includeMethods: copyMethods,
        includeProductPrices: copyPrices,
        results,
      };
      setReport(next);
      setReportStorageFailed(!saveCopyReport(next, ports.reportStorage));
      setLocalError('review-targets');
      return;
    }

    setBusy(true);
    setLocalError(null);
    setReportStorageFailed(false);
    const results: PlacementSetupCopyTargetResult[] =
      retry && report?.sourceId === activeSource.id ? [...report.results] : [];
    let reportSaveFailed = false;
    const baseReport = (): PlacementSetupCopyReport => ({
      version: 2,
      example,
      sourceId: activeSource.id,
      sourceTitle: activeSource.title,
      sourceKind: source ? 'current' : 'saved',
      sourceSignature,
      selectedViewIds: [...copyViewIds],
      includeMethods: copyMethods,
      includeProductPrices: copyPrices,
      results: [...results],
    });
    try {
      for (const { id, product } of targets) {
        if (!product) continue;
        const prior = results.findIndex((result) => result.targetId === id);
        let result: PlacementSetupCopyTargetResult;
        try {
          const copied = copyPlacementSetup(activeSource, product, {
            selectedViewIds: copyViewIds,
            includeMethods: copyMethods,
            includePrices: copyPrices,
          });
          if (copied.kind === 'error') {
            result = {
              targetId: id,
              title: product.title,
              status: copied.reason === 'id-collision' ? 'failed' : 'blocked',
              reason: copied.reason,
            };
          } else {
            await ports.save(copied.product, {
              sourceSignature,
              selectedViewIds: [...copyViewIds],
              includeMethods: copyMethods,
              includePrices: copyPrices,
            });
            result = {
              targetId: id,
              title: product.title,
              status: 'copied',
              reason: 'copied',
              summary: copied.summary,
            };
            setCatalogRevision((revision) => revision + 1);
          }
        } catch (error) {
          result = {
            targetId: id,
            title: product.title,
            status: 'failed',
            reason:
              error && typeof error === 'object' && 'code' in error && error.code === 'storage-write-failed'
                ? 'storage-write-failed'
                : 'copy-unexpected-failure',
          };
        }
        if (prior >= 0) results[prior] = result;
        else results.push(result);
        setReport(baseReport());
        if (!saveCopyReport(baseReport(), ports.reportStorage)) reportSaveFailed = true;
      }
      const completed = baseReport();
      setReport(completed);
      setReportStorageFailed(reportSaveFailed);
      if (completed.results.some((result) => result.status === 'copied')) onComplete?.(completed);
    } finally {
      setBusy(false);
    }
  }

  function retryFailed() {
    if (!report || report.sourceId !== activeSource?.id || report.sourceSignature !== sourceSignature) return;
    const ids = report.results.filter((result) => result.status === 'failed').map((result) => result.targetId);
    if (ids.length) void copyTo(ids, true);
  }

  const hasCopied = !!report?.results.some((result) => result.status === 'copied');
  const hasUncopied = !!report?.results.some((result) => result.status !== 'copied');
  const copiedResults = report?.results.filter((result) => result.status === 'copied') ?? [];
  const unresolvedResults = report?.results.filter((result) => result.status !== 'copied') ?? [];
  const heading = showResultsOnly
    ? hasCopied
      ? hasUncopied
        ? translateUi('editor:placementSetupCopyDialog.headings.someProductsNeedAttention')
        : translateUi('editor:placementSetupCopyDialog.headings.setupCopied')
      : translateUi('editor:placementSetupCopyDialog.headings.copyNeedsAttention')
    : stage === 'review' || source
      ? translateUi('editor:placementSetupCopyDialog.headings.copySetupToProducts')
      : translateUi('editor:placementSetupCopyDialog.headings.chooseSourceSetup');
  const localErrorMessage =
    localError === 'source-changed'
      ? translateUi(
          'editor:placementSetupCopyDialog.theSourceSetupHasChangedOrCanTBeVerifiedStartANewCopyForTheRemainingProducts',
        )
      : localError === 'choose-target'
        ? translateUi('editor:placementSetupCopyDialog.chooseAtLeastOneDestinationProduct')
        : localError === 'review-targets'
          ? translateUi('editor:placementSetupCopyDialog.errors.reviewTargetList')
          : '';
  const chosenTargets = selectedTargetIds.map(
    (id) => targetById.get(id) ?? catalog.find((product) => product.id === id) ?? { id, title: id, images: [] },
  );

  function productImage(product: Pick<PlacementProduct, 'images'> | undefined) {
    if (!product) return null;
    return product.images[0] ? (
      <s-thumbnail src={product.images[0].url} alt="" size="small" />
    ) : (
      <span class="placement-setup-copy__product-image" aria-hidden="true">
        <s-icon type="product" />
      </span>
    );
  }

  function destinations() {
    return (
      <PlacementCopyDestinations
        products={chosenTargets.map((product) => ({ ...product, title: productLabel(product.id, product.title) }))}
        total={selectedTargetIds.length}
        busy={busy}
        onChange={!source ? close : undefined}
      />
    );
  }

  function blockers() {
    return (
      preflightBlockers.length > 0 && (
        <s-banner
          tone="warning"
          heading={translateUi('editor:placementSetupCopyDialog.someProductsCanTReceiveThisSetup')}
        >
          <div class="placement-setup-copy__blockers">
            {preflightBlockers.map((blocker) => {
              const product = targetById.get(blocker.targetId) ?? catalog.find(({ id }) => id === blocker.targetId);
              const label = product ? productLabel(product.id, product.title) : undefined;
              return (
                <div key={blocker.targetId} class="placement-setup-copy__blocker">
                  <div>
                    <s-text type="strong">
                      {label ?? translateUi('editor:placementSetupCopyDialog.source.unavailableProduct')}
                    </s-text>
                    <s-text>{resultMessage(blocker.reason, translateUi)}</s-text>
                  </div>
                  <s-button
                    variant="tertiary"
                    accessibilityLabel={translateUi('editor:placementSetupCopyDialog.selection.removeFromSelection', {
                      productName: label ?? blocker.targetId,
                    })}
                    disabled={busy}
                    onClick={() => toggleTarget(blocker.targetId, false)}
                  >
                    {translateUi('editor:placementSetupCopyDialog.remove')}
                  </s-button>
                </div>
              );
            })}
          </div>
        </s-banner>
      )
    );
  }

  return (
    <s-modal
      id={modalId.current}
      ref={modal}
      data-method-dialog
      heading={heading}
      size="base"
      onShow={() => {
        opening.current = false;
      }}
      onHide={() => {
        if (active.current && !busy) dismissalRequested.current = true;
      }}
      onAfterShow={() => {
        opening.current = false;
        // As in MethodDialog, retain the owner while Polaris awaits host show.
        if (dismissalRequested.current || !active.current) {
          modal.current?.hideOverlay();
          closeOnce();
          return;
        }
        modal.current?.querySelector<HTMLElement>('s-search-field, [data-copy-stage]')?.focus();
      }}
      onAfterHide={() => {
        if (!active.current) return;
        if (busy) {
          // Keep a running copy visible if Escape or the native close control dismisses it.
          opening.current = true;
          modal.current?.showOverlay();
          return;
        }
        if (!opening.current) closeOnce();
      }}
    >
      <div class="placement-setup-copy" aria-busy={loading || hydrating || busy}>
        {loading || hydrating ? (
          <div class="placement-setup-copy__loading" role="status">
            <s-spinner
              size="base"
              accessibilityLabel={translateUi('editor:placementSetupCopyDialog.loadingProducts')}
            />
          </div>
        ) : loadError || hydrationError ? (
          <s-banner tone="critical" heading={translateUi('editor:placementSetupCopyDialog.productsCouldNotBeLoaded')}>
            <s-button onClick={() => setLoadAttempt((attempt) => attempt + 1)}>
              {translateUi('editor:placementSetupCopyDialog.tryAgain')}
            </s-button>
          </s-banner>
        ) : (
          <section
            ref={stageRoot}
            tabIndex={-1}
            data-copy-stage={stage}
            class="placement-setup-copy__stage"
            aria-label={heading}
          >
            {!showResultsOnly && stage === 'choose' && (
              <div class="placement-setup-copy__chooser">
                {!source && destinations()}
                {source && (
                  <div class="placement-setup-copy__source-context">
                    {productImage(source)}
                    <div>
                      <s-text color="subdued">{translateUi('editor:placementSetupCopyDialog.fromCurrentDraft')}</s-text>
                      <s-text type="strong">{productLabel(source.id, source.title)}</s-text>
                    </div>
                  </div>
                )}
                {source && !sourceValid && (
                  <s-banner
                    tone="critical"
                    heading={translateUi(
                      source.views.length
                        ? 'editor:placementSetupCopyDialog.headings.checkSourceSetup'
                        : 'editor:placementSetupCopyDialog.headings.addViewFirst',
                    )}
                  >
                    {source.views.length
                      ? translateUi('editor:placementSetupCopyDialog.errors.invalidSourceValues')
                      : translateUi('editor:placementSetupCopyDialog.errors.sourceNeedsView')}
                  </s-banner>
                )}
                <s-search-field
                  label={translateUi(
                    source
                      ? 'editor:placementSetupCopyDialog.search.destinationProducts'
                      : 'editor:placementSetupCopyDialog.search.sourceSetups',
                  )}
                  labelAccessibilityVisibility="exclusive"
                  name="copyResourceSearch"
                  placeholder={translateUi(
                    source
                      ? 'editor:placementSetupCopyDialog.search.productsPlaceholder'
                      : 'editor:placementSetupCopyDialog.search.savedSetupsPlaceholder',
                  )}
                  value={query}
                  onInput={(event) => setQuery(event.currentTarget.value)}
                />
                {source && (
                  <div class="placement-setup-copy__picker-toolbar">
                    <s-text type="strong">
                      {translateUi('editor:placementSetupCopyDialog.selection.destinationCount', {
                        count: selectedTargetIds.length,
                        formattedCount: new Intl.NumberFormat(formatLocale).format(selectedTargetIds.length),
                      })}
                    </s-text>
                    <s-button
                      variant="tertiary"
                      disabled={!selectedTargetIds.length && !selectedOnly}
                      onClick={() => setSelectedOnly((value) => !value)}
                    >
                      {selectedOnly
                        ? translateUi('editor:placementSetupCopyDialog.selection.showAll')
                        : translateUi('editor:placementSetupCopyDialog.selection.showSelected', {
                            count: selectedTargetIds.length,
                            formattedCount: new Intl.NumberFormat(formatLocale).format(selectedTargetIds.length),
                          })}
                    </s-button>
                  </div>
                )}
                {!source && (
                  <div class="placement-setup-copy__picker-toolbar">
                    <s-text type="strong">
                      {translateUi('editor:placementSetupCopyDialog.selection.sourceCount', {
                        count: visibleSources.length,
                        formattedCount: new Intl.NumberFormat(formatLocale).format(visibleSources.length),
                      })}
                    </s-text>
                  </div>
                )}
                {pageItems.length ? (
                  <fieldset
                    class="placement-setup-copy__picker-list"
                    aria-label={translateUi(
                      source
                        ? 'editor:placementSetupCopyDialog.selection.targetProducts'
                        : 'editor:placementSetupCopyDialog.selection.sourceSetups',
                    )}
                  >
                    {pageItems.map((product) => {
                      const pickerLabel = productLabel(product.id, product.title);
                      if (!source)
                        return (
                          <s-clickable
                            key={product.id}
                            inlineSize="100%"
                            accessibilityLabel={translateUi('editor:placementSetupCopyDialog.selection.useSetupFrom', {
                              productName: pickerLabel,
                            })}
                            disabled={selectedTargetIds.includes(product.id) || product.configured === false}
                            onClick={() => chooseSource(product)}
                          >
                            <div class="placement-setup-copy__resource-row placement-setup-copy__source-row">
                              {productImage(product)}
                              <div class="placement-setup-copy__resource-copy">
                                <s-text type="strong">{pickerLabel}</s-text>
                                <s-text color="subdued">
                                  {selectedTargetIds.includes(product.id)
                                    ? translateUi('editor:placementSetupCopyDialog.selection.selectedAsDestination')
                                    : translateUi(
                                        product.configured === true
                                          ? 'editor:placementSetupCopyDialog.status.setupExists'
                                          : 'editor:placementSetupCopyDialog.status.couldNotVerify',
                                      )}
                                </s-text>
                              </div>
                              <s-icon type="chevron-right" />
                            </div>
                          </s-clickable>
                        );
                      const selected = selectedTargetIds.includes(product.id);
                      const readiness =
                        product.configured === false
                          ? 'ready'
                          : product.configured === true
                            ? 'configured'
                            : 'unavailable';
                      const disabled = busy || product.configured === true;
                      return (
                        // biome-ignore lint/a11y/noStaticElementInteractions: The native child checkbox is the selection control; this row only extends its pointer hit area.
                        // biome-ignore lint/a11y/useKeyWithClickEvents: Keyboard selection is handled once by the child checkbox, with no second tab stop.
                        <div
                          key={product.id}
                          class={`placement-setup-copy__resource-row${selected ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`}
                          onClick={(event) => {
                            // The native checkbox is the sole keyboard control; the row extends its pointer hit area.
                            if (disabled) return;
                            if (
                              event
                                .composedPath()
                                .some((node) => node instanceof HTMLElement && node.localName === 's-checkbox')
                            )
                              return;
                            toggleTarget(product.id, !selected);
                          }}
                        >
                          <s-checkbox
                            label={pickerLabel}
                            labelAccessibilityVisibility="exclusive"
                            name="targetProducts"
                            checked={selected}
                            disabled={disabled}
                            onChange={(event) => toggleTarget(product.id, event.currentTarget.checked)}
                          />
                          {productImage(product)}
                          <span class="placement-setup-copy__product-title">{pickerLabel}</span>
                          {readiness !== 'ready' && (
                            <s-badge tone="neutral">
                              {translateUi(
                                readiness === 'configured'
                                  ? 'editor:placementSetupCopyDialog.status.setupExists'
                                  : 'editor:placementSetupCopyDialog.status.couldNotVerify',
                              )}
                            </s-badge>
                          )}
                        </div>
                      );
                    })}
                  </fieldset>
                ) : (
                  <s-empty-state
                    heading={
                      query
                        ? translateUi('editor:placementSetupCopyDialog.empty.noMatchesFound')
                        : source
                          ? selectedOnly
                            ? translateUi('editor:placementSetupCopyDialog.empty.noProductsSelected')
                            : translateUi('editor:placementSetupCopyDialog.empty.noOtherProducts')
                          : translateUi('editor:placementSetupCopyDialog.empty.noSetupsToCopy')
                    }
                  >
                    <s-paragraph>
                      {query
                        ? translateUi('editor:placementSetupCopyDialog.empty.tryAnotherSearch')
                        : source
                          ? selectedOnly
                            ? translateUi('editor:placementSetupCopyDialog.empty.showAllProducts')
                            : translateUi('editor:placementSetupCopyDialog.empty.addProductFirst')
                          : translateUi('editor:placementSetupCopyDialog.empty.saveSetupFirst')}
                    </s-paragraph>
                  </s-empty-state>
                )}
                {pageCount > 1 && (
                  <div class="placement-setup-copy__pagination">
                    <s-button
                      icon="chevron-left"
                      accessibilityLabel={translateUi('editor:placementSetupCopyDialog.previousProducts')}
                      disabled={currentPage === 0}
                      onClick={() => setChooserPage((page) => Math.max(0, page - 1))}
                    />
                    <s-text>
                      {translateUi('editor:placementSetupCopyDialog.counts.pagination', {
                        start: new Intl.NumberFormat(formatLocale).format(currentPage * 25 + 1),
                        end: new Intl.NumberFormat(formatLocale).format(
                          Math.min((currentPage + 1) * 25, chooserItems.length),
                        ),
                        total: new Intl.NumberFormat(formatLocale).format(chooserItems.length),
                      })}
                    </s-text>
                    <s-button
                      icon="chevron-right"
                      accessibilityLabel={translateUi('editor:placementSetupCopyDialog.nextProducts')}
                      disabled={currentPage + 1 >= pageCount}
                      onClick={() => setChooserPage((page) => page + 1)}
                    />
                  </div>
                )}
                {source && (
                  <s-text color="subdued">
                    {translateUi('editor:placementSetupCopyDialog.existingSetupsAreProtected')}
                  </s-text>
                )}
                {!report && resumableReport && (
                  <s-button
                    variant="tertiary"
                    onClick={() => {
                      setSelectedTargetIds(resumableReport.results.map((result) => result.targetId));
                      setHydrating(true);
                      setSnapshots([]);
                      setStage('review');
                      setReport(resumableReport);
                      setResumedReport(true);
                      setIncludeProductPrices(resumableReport.includeProductPrices);
                      if (!source) {
                        setSourceId(resumableReport.sourceId);
                        setSelectedViewIds(resumableReport.selectedViewIds);
                      }
                    }}
                  >
                    {translateUi('editor:placementSetupCopyDialog.previousCopyResults')}
                  </s-button>
                )}
              </div>
            )}
            {!showResultsOnly && stage === 'review' && activeSource && (
              <div class="placement-setup-copy__review">
                {blockers()}
                {selectedTargetIds.length === 0 && (
                  <s-banner tone="warning">
                    {translateUi('editor:placementSetupCopyDialog.chooseAtLeastOneDestinationProduct')}
                  </s-banner>
                )}
                {sourceProofFailed && (
                  <s-banner tone="critical">
                    {translateUi(
                      'editor:placementSetupCopyDialog.theSourceSetupCouldNotBeVerifiedReopenThisCopyTaskToTryAgain',
                    )}
                  </s-banner>
                )}
                <PlacementSetupCopyReview
                  source={activeSource}
                  sourceLabel={productLabel(activeSource.id, activeSource.title)}
                  sourceKind={source ? 'current' : 'saved'}
                  selectedViewIds={selectedViewIds}
                  includeProductPrices={includeProductPrices}
                  busy={busy}
                  onViewsChange={setSelectedViewIds}
                  onPricesChange={setIncludeProductPrices}
                >
                  {destinations()}
                </PlacementSetupCopyReview>
                {localErrorMessage && <s-banner tone="critical">{localErrorMessage}</s-banner>}
              </div>
            )}
            {reportStorageFailed && (
              <s-banner tone="warning">
                {translateUi('editor:placementSetupCopyDialog.theResultReportCouldNotBeSavedToThisBrowserSession')}
              </s-banner>
            )}
            {showResultsOnly && report && (
              <section
                class="placement-setup-copy__results"
                aria-label={translateUi('editor:placementSetupCopyDialog.copyResults')}
                aria-live="polite"
              >
                <s-text color="subdued">
                  {translateUi('editor:placementSetupCopyDialog.source.reportTitle', {
                    sourceTitle: report.sourceTitle,
                  })}
                </s-text>
                {copiedResults.length > 0 && (
                  <div class="placement-setup-copy__success" role="status">
                    <div class="placement-setup-copy__success-copy">
                      <s-text type="strong">
                        {translateUi('editor:placementSetupCopyDialog.results.copiedTo', {
                          count: copiedResults.length,
                          formattedCount: new Intl.NumberFormat(formatLocale).format(copiedResults.length),
                        })}
                      </s-text>
                      <s-text color="subdued">
                        {translateUi(
                          'editor:placementSetupCopyDialog.chooseATargetImageAndReviewAlignmentBeforePublishing',
                        )}
                      </s-text>
                    </div>
                    {copiedResults[0] && (
                      <s-link
                        href={productEditorHref(copiedResults[0].targetId)}
                        accessibilityLabel={translateUi('editor:placementSetupCopyDialog.actions.reviewCopiedSetup', {
                          productName: productLabel(copiedResults[0].targetId, copiedResults[0].title),
                        })}
                      >
                        {translateUi('editor:placementSetupCopyDialog.reviewACopiedSetup')}
                      </s-link>
                    )}
                  </div>
                )}
                {unresolvedResults.length > 0 && (
                  <fieldset
                    class="placement-setup-copy__result-list"
                    aria-label={translateUi('editor:placementSetupCopyDialog.productsNeedingAttention')}
                  >
                    {unresolvedResults.map((result) => (
                      <div class="placement-setup-copy__result" key={result.targetId}>
                        {productImage(targetById.get(result.targetId))}
                        <div>
                          <s-text type="strong">{productLabel(result.targetId, result.title)}</s-text>
                          <s-paragraph>{resultMessage(result.reason, translateUi)}</s-paragraph>
                          {result.summary && (
                            <s-text color="subdued">
                              {translateUi('editor:placementSetupCopyDialog.counts.sourceSummary', {
                                viewSummary: countLabel(result.summary.views, 'view', translateUi, formatLocale),
                                placementSummary: countLabel(
                                  result.summary.placements,
                                  'placement',
                                  translateUi,
                                  formatLocale,
                                ),
                              })}
                            </s-text>
                          )}
                        </div>
                        <s-badge tone={statusTone(result.status)}>{statusLabel(result.status, translateUi)}</s-badge>
                      </div>
                    ))}
                  </fieldset>
                )}
                {report.results.some((result) => result.status === 'failed') && (
                  <>
                    <s-button
                      disabled={
                        busy ||
                        report.sourceId !== activeSource?.id ||
                        !sourceSignature ||
                        report.sourceSignature !== sourceSignature
                      }
                      onClick={retryFailed}
                    >
                      {translateUi('editor:placementSetupCopyDialog.retryFailedTargets')}
                    </s-button>
                    {(!report.sourceSignature ||
                      sourceProofFailed ||
                      (sourceSignature && report.sourceSignature !== sourceSignature)) && (
                      <s-paragraph>
                        {translateUi(
                          'editor:placementSetupCopyDialog.theSourceSetupHasChangedOrCanTBeVerifiedStartANewCopyForTheRemainingProducts',
                        )}
                      </s-paragraph>
                    )}
                  </>
                )}
                {!hasCopied && !resumedReport && (
                  <s-button
                    variant="tertiary"
                    onClick={() => {
                      setReport(null);
                      setLocalError(null);
                      setStage('review');
                    }}
                  >
                    {translateUi('editor:placementSetupCopyDialog.backToReview')}
                  </s-button>
                )}
              </section>
            )}
          </section>
        )}
      </div>
      {(showResultsOnly || source || stage === 'review') && (
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={
            busy ||
            (!showResultsOnly &&
              (hydrating ||
                loading ||
                !!loadError ||
                hydrationError ||
                (stage === 'review' ? !canCopy : !sourceValid || !selectedTargetIds.length)))
          }
          loading={busy}
          onClick={() => {
            if (showResultsOnly) close();
            else if (stage === 'choose') {
              setHydrating(true);
              setSnapshots([]);
              setStage('review');
            } else void copyTo(selectedTargetIds);
          }}
        >
          {showResultsOnly
            ? translateUi('common:actions.close')
            : stage === 'choose'
              ? translateUi('editor:placementWorkflowPreview.publicationActions.reviewSetup')
              : translateUi('editor:placementSetupCopyDialog.actions.copyTo', {
                  count: selectedTargetIds.length,
                  formattedCount: new Intl.NumberFormat(formatLocale).format(selectedTargetIds.length),
                })}
        </s-button>
      )}
      {!showResultsOnly && (
        <s-button slot="secondary-actions" disabled={busy} onClick={stage === 'review' ? backToChooser : close}>
          {stage === 'review'
            ? translateUi('editor:placementSetupCopyDialog.actions.back')
            : translateUi('common:actions.cancel')}
        </s-button>
      )}
    </s-modal>
  );
}
