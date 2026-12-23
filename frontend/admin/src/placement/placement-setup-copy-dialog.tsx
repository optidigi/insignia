/** Selected staged copy dialog; persistence and catalog ownership are supplied by its host. */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { readablePrice } from '../methods/method-workflow-prices.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { productNumber } from '../shared/product-number.ts';
import { pickProducts, productPickerAvailable } from '../shared/product-picker.ts';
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

/** So that the review can read every chosen product in time. */
const maxTargets = 100;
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
type CopyTarget = Pick<PlacementProduct, 'id' | 'title'> & { images: { url: string }[] };
export interface PlacementProductSnapshot {
  id: string;
  product: PlacementProduct | null;
}
export interface PlacementSetupCopyPorts {
  /** Tenant/installation scope for transient operation reports; null until authorized load. */
  scope(): string | null;
  reportStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** Reads whose setups these are; comes before `hydrate`. */
  load(signal: AbortSignal): Promise<void>;
  hydrate(ids: readonly string[], signal: AbortSignal): Promise<PlacementProductSnapshot[]>;
  inspect(product: PlacementProduct): { product: PlacementProduct; readiness: PlacementSetupCopyReadiness };
  save(product: PlacementProduct, intent: PlacementSetupCopyIntent): Promise<void>;
}
const unavailablePorts: PlacementSetupCopyPorts = {
  scope: () => null,
  reportStorage: null,
  load: async () => {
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
  /** The editor's current valid snapshot. */
  source?: PlacementProduct;
  /** Without `source`: the product whose saved draft is copied. */
  sourceId?: string;
  onClose(): void;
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
  source: currentSource,
  sourceId,
  onClose,
  onComplete,
}: PlacementSetupCopyDialogProps) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const ports = providedPorts ?? unavailablePorts;
  const example = ports.scope() ?? 'unavailable';
  const [snapshots, setSnapshots] = useState<PlacementProduct[]>([]);
  const [hydrating, setHydrating] = useState(false);
  const [hydrationError, setHydrationError] = useState(false);
  const retireHydration = useRef<(() => void) | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [stage, setStage] = useState<'choose' | 'review'>('choose');
  const [savedSource, setSavedSource] = useState<PlacementProduct>();
  const source = currentSource ?? savedSource;
  const sourceKind = currentSource ? 'current' : 'saved';
  const [targets, setTargets] = useState<CopyTarget[]>([]);
  const selectedTargetIds = targets.map(({ id }) => id);
  const [pickFailed, setPickFailed] = useState(false);
  const picking = useRef<'no' | 'hiding' | 'open'>('no');
  const picked = useRef(false);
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
  const modalId = useRef('');
  if (!modalId.current) modalId.current = `insignia-copy-dialog-${crypto.randomUUID()}`;
  const modal = useRef<HTMLElementTagNameMap['s-modal']>(null);
  const stageRoot = useRef<HTMLElement>(null);
  const chooseButton = useRef<HTMLElementTagNameMap['s-button']>(null);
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
    if (loading || hydrating) return;
    const frame = requestAnimationFrame(() => {
      stageRoot.current?.focus({ preventScroll: true });
      stageRoot.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [stage, loading, hydrating]);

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
      .load(controller.signal)
      .then(async () => {
        if (!currentSource && sourceId) {
          const [saved] = await ports.hydrate([sourceId], controller.signal);
          const inspected = saved?.product ? ports.inspect(saved.product) : null;
          if (!inspected || inspected.readiness === 'unavailable') throw new Error('Source setup unavailable');
          if (current) setSavedSource(placementProductSchema.parse(inspected.product));
        }
        if (current) {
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
    setSelectedViewIds(source?.views.map((view) => view.id) ?? []);
    setReport(null);
    setResumedReport(false);
  }, [source?.id]);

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
      .hydrate(selectedTargetIds, controller.signal)
      .then((results) => {
        if (!current || controller.signal.aborted) return;
        const products = results.flatMap((result) =>
          result.product ? [placementProductSchema.parse(result.product)] : [],
        );
        setSnapshots(products);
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
    // Removing a product in the review needs no new read of the others.
  }, [stage, loading, loadAttempt]);

  const sourceValid = !!source && isCopyableSource(source);
  const sourceData = useMemo(
    () => (sourceValid && source ? JSON.stringify(placementProductSchema.parse(source)) : ''),
    [source, sourceValid],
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
    for (const { title } of [...targets, ...(source && !selectedTargetIds.includes(source.id) ? [source] : [])]) {
      if (seen.has(title)) duplicates.add(title);
      seen.add(title);
    }
    return duplicates;
  }, [targets, source]);
  function productLabel(id: string, title: string) {
    if (!duplicateTitles.has(title)) return title;
    const number = productNumber(id);
    return `${title} · ${number ? `#${number}` : id}`;
  }
  const chosenViews = source?.views.filter((view) => selectedViewIds.includes(view.id)) ?? [];
  const showResultsOnly = report !== null;
  const preflightBlockers: { targetId: string; reason: CopyResultReason }[] = selectedTargetIds.flatMap(
    (id): { targetId: string; reason: CopyResultReason }[] => {
      if (!source) return [];
      if (id === source.id) return [{ targetId: id, reason: 'same-product' as const }];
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

  /** Shopify's picker is a dialog of its own: this one steps aside for it and returns with the answer. */
  function chooseProducts() {
    if (busy || picking.current !== 'no') return;
    setPickFailed(!productPickerAvailable());
    if (!productPickerAvailable()) return;
    picking.current = 'hiding';
    modal.current?.hideOverlay();
  }

  async function openPicker() {
    picking.current = 'open';
    try {
      const products = await pickProducts({
        multiple: maxTargets,
        selectionIds: selectedTargetIds.map((id) => ({ id })),
      });
      if (products)
        setTargets(
          products.map(({ id, title, images }) => ({
            id,
            title,
            images: (images ?? []).flatMap(({ originalSrc }) => (originalSrc ? [{ url: originalSrc }] : [])),
          })),
        );
    } catch {
      setPickFailed(true);
    }
    if (!active.current) return;
    picking.current = 'no';
    picked.current = true;
    opening.current = true;
    modal.current?.showOverlay();
  }

  function removeTargets(ids: string[]) {
    setTargets((current) => current.filter(({ id }) => !ids.includes(id)));
    // The pressed button goes with its product.
    stageRoot.current?.focus({ preventScroll: true });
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
    if (busy || !source || !sourceValid || !copyViewIds.length) return;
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
    const copies = targetSelection.map((id) => ({ id, product: currentTargetById.get(id) }));
    const blockers: CopyPreflightBlocker[] = [];
    for (const { id, product } of copies) {
      if (id === source.id) blockers.push({ id, product, status: 'blocked', reason: 'same-product' });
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
        retry && report?.sourceId === source.id ? [...report.results] : [];
      for (const { id, product } of copies) {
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
        sourceId: source.id,
        sourceTitle: source.title,
        sourceKind,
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
      retry && report?.sourceId === source.id ? [...report.results] : [];
    let reportSaveFailed = false;
    const baseReport = (): PlacementSetupCopyReport => ({
      version: 2,
      example,
      sourceId: source.id,
      sourceTitle: source.title,
      sourceKind,
      sourceSignature,
      selectedViewIds: [...copyViewIds],
      includeMethods: copyMethods,
      includeProductPrices: copyPrices,
      results: [...results],
    });
    try {
      for (const { id, product } of copies) {
        if (!product) continue;
        const prior = results.findIndex((result) => result.targetId === id);
        let result: PlacementSetupCopyTargetResult;
        try {
          const copied = copyPlacementSetup(source, product, {
            selectedViewIds: copyViewIds,
            includeMethods: copyMethods,
            includePrices: copyPrices,
            defaultSizeName: translateUi('editor:placementWorkflowPreview.defaultNames.standardSize'),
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
    if (!report || report.sourceId !== source?.id || report.sourceSignature !== sourceSignature) return;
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
    : translateUi('editor:placementSetupCopyDialog.headings.copySetupToProducts');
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
  const chosenTargets = targets.map((target) => targetById.get(target.id) ?? target);

  function productImage(product: Pick<CopyTarget, 'images'> | undefined) {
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
          {preflightBlockers.length > 1 && (
            <s-button
              slot="secondary-actions"
              disabled={busy}
              onClick={() => removeTargets(preflightBlockers.map(({ targetId }) => targetId))}
            >
              {translateUi('editor:placementSetupCopyDialog.selection.removeAll')}
            </s-button>
          )}
          <div class="placement-setup-copy__blockers">
            {preflightBlockers.map((blocker) => {
              const title = targets.find(({ id }) => id === blocker.targetId)?.title ?? blocker.targetId;
              const label = productLabel(blocker.targetId, title);
              return (
                <div key={blocker.targetId} class="placement-setup-copy__blocker">
                  <div>
                    <s-text type="strong">{label}</s-text>
                    <s-text>{resultMessage(blocker.reason, translateUi)}</s-text>
                  </div>
                  <s-button
                    variant="tertiary"
                    accessibilityLabel={translateUi('editor:placementSetupCopyDialog.selection.removeFromSelection', {
                      productName: label,
                    })}
                    disabled={busy}
                    onClick={() => removeTargets([blocker.targetId])}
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
        if (active.current && !busy && picking.current === 'no') dismissalRequested.current = true;
      }}
      onAfterShow={() => {
        opening.current = false;
        // As in MethodDialog, retain the owner while Polaris awaits host show.
        if (dismissalRequested.current || !active.current) {
          modal.current?.hideOverlay();
          closeOnce();
          return;
        }
        if (picking.current === 'hiding') {
          modal.current?.hideOverlay();
          return;
        }
        if (picked.current) {
          picked.current = false;
          chooseButton.current?.focus();
          return;
        }
        modal.current?.querySelector<HTMLElement>('[data-copy-stage]')?.focus();
      }}
      onAfterHide={() => {
        if (!active.current) return;
        if (picking.current !== 'no') {
          if (picking.current === 'hiding') void openPicker();
          return;
        }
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
        {loading || hydrating || (!source && !loadError) ? (
          <div class="placement-setup-copy__loading" role="status">
            <s-spinner
              size="base"
              accessibilityLabel={translateUi('editor:placementSetupCopyDialog.loadingProducts')}
            />
          </div>
        ) : !source || loadError || hydrationError ? (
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
                <div class="placement-setup-copy__source-context">
                  {productImage(source)}
                  <div>
                    <s-text color="subdued">
                      {translateUi(
                        currentSource
                          ? 'editor:placementSetupCopyReview.fromCurrentDraft'
                          : 'editor:placementSetupCopyReview.fromSavedDraft',
                      )}
                    </s-text>
                    <s-text type="strong">{productLabel(source.id, source.title)}</s-text>
                  </div>
                </div>
                {!sourceValid && (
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
                {targets.length ? (
                  destinations()
                ) : (
                  <s-text type="strong">
                    {translateUi('editor:placementSetupCopyDialog.selection.noProductsSelected')}
                  </s-text>
                )}
                {pickFailed && (
                  <s-banner tone="warning">
                    {translateUi('editor:placementSetupCopyDialog.selection.pickerFailed')}
                  </s-banner>
                )}
                <div>
                  <s-button ref={chooseButton} onClick={chooseProducts}>
                    {translateUi(
                      targets.length
                        ? 'editor:placementSetupCopyDialog.selection.changeProducts'
                        : 'editor:placementSetupCopyDialog.selection.chooseProducts',
                    )}
                  </s-button>
                </div>
                <s-text color="subdued">
                  {translateUi('editor:placementSetupCopyDialog.selection.help', {
                    formattedCount: new Intl.NumberFormat(formatLocale).format(maxTargets),
                  })}
                </s-text>
                {!report && resumableReport && (
                  <s-button
                    variant="tertiary"
                    onClick={() => {
                      setTargets(
                        resumableReport.results.map(({ targetId, title }) => ({ id: targetId, title, images: [] })),
                      );
                      setHydrating(true);
                      setSnapshots([]);
                      setStage('review');
                      setReport(resumableReport);
                      setResumedReport(true);
                      setIncludeProductPrices(resumableReport.includeProductPrices);
                    }}
                  >
                    {translateUi('editor:placementSetupCopyDialog.previousCopyResults')}
                  </s-button>
                )}
              </div>
            )}
            {!showResultsOnly && stage === 'review' && (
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
                  source={source}
                  sourceLabel={productLabel(source.id, source.title)}
                  sourceKind={sourceKind}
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
                        report.sourceId !== source?.id ||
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
