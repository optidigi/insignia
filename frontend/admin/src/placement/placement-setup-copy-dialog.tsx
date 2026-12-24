/** Selected staged copy dialog; persistence and catalog ownership are supplied by its host. */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { readablePrice } from '../methods/method-workflow-prices.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { productNumber } from '../shared/product-number.ts';
import { pickProducts, productPickerAvailable } from '../shared/product-picker.ts';
import PlacementCopyDestinations, { CopyProductDetails } from './placement-copy-destinations.tsx';
import {
  type CopyPlacementSetupError,
  type CopyPlacementSetupSummary,
  copyPlacementSetup,
  type MethodLinks,
} from './placement-setup-copy.mts';
import PlacementSetupCopyReview from './placement-setup-copy-review.tsx';
import {
  type PlacementProduct,
  placementProductSchema,
  validatePlacementProduct,
} from './placement-workflow-model.mts';

const maxTargets = 100;
/** How long a press waits for the source and an earlier report before Shopify's picker opens without them. */
const openWithinMs = 1_000;
const reportPrefix = 'insignia-placement-copy-report-v1:';

type CopyStatus = 'copied' | 'failed' | 'blocked' | 'already-configured' | 'unavailable';
type CopyResultReason =
  CopyPlacementSetupError | 'target-state-unavailable' | 'storage-write-failed' | 'copy-unexpected-failure' | 'copied';
type CopyCountKind = 'product' | 'setup' | 'view' | 'placement';
type AdminTranslator = ReturnType<typeof useAdminLocale>['t'];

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
  inspect(product: PlacementProduct): {
    product: PlacementProduct;
    readiness: PlacementSetupCopyReadiness;
    links?: MethodLinks;
  };
  save(product: PlacementProduct, intent: PlacementSetupCopyIntent, links: MethodLinks): Promise<void>;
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
  /** The method links of `source`, from the same moment. */
  sourceLinks?: MethodLinks;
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
      !report.results.every(isCopyTargetResult)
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
      // Earlier versions kept reasons that are no longer given.
      const reason = isCopyResultReason(value.reason) ? value.reason : earlierReason(value.status);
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
    value === 'target-state-unavailable' ||
    value === 'storage-write-failed' ||
    value === 'copy-unexpected-failure' ||
    value === 'copied'
  );
}

function isCopyTargetResult(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.targetId === 'string' &&
    typeof value.title === 'string' &&
    isCopyStatus(value.status) &&
    (typeof value.reason === 'string' || typeof value.message === 'string')
  );
}

function earlierReason(status: CopyStatus): CopyResultReason {
  switch (status) {
    case 'copied':
      return 'copied';
    case 'failed':
      return 'copy-unexpected-failure';
    case 'already-configured':
      return 'target-has-views';
    case 'blocked':
    case 'unavailable':
      return 'target-state-unavailable';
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
    case 'target-state-unavailable':
      return t('editor:placementSetupCopyDialog.results.targetStateCouldNotBeChecked');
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

/** Focus that is already on something in the dialog stays there: a quick keyboard user got ahead of it. */
function focusStage(dialog: HTMLElement | null, options?: FocusOptions) {
  const focused = document.activeElement;
  if (focused !== dialog && dialog?.contains(focused)) return;
  dialog?.querySelector<HTMLElement>('[data-copy-stage]')?.focus(options);
}

export default function PlacementSetupCopyDialog({
  ports: providedPorts,
  source: currentSource,
  sourceLinks: currentLinks,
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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [savedSource, setSavedSource] = useState<PlacementProduct>();
  const [savedLinks, setSavedLinks] = useState<MethodLinks>();
  const source = currentSource ?? savedSource;
  const sourceLinks = currentSource ? currentLinks : savedLinks;
  const sourceKind = currentSource ? 'current' : 'saved';
  const [targets, setTargets] = useState<CopyTarget[]>([]);
  const selectedTargetIds = targets.map(({ id }) => id);
  const [pickFailed, setPickFailed] = useState(false);
  const picking = useRef<'no' | 'hiding' | 'open'>('no');
  /** The press that opened this was answered: by the picker, or by this dialog. */
  const started = useRef(false);
  const shown = useRef(false);
  const pickCancelled = useRef(false);
  const [selectedViewIds, setSelectedViewIds] = useState<string[]>(() => source?.views.map((view) => view.id) ?? []);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [includeProductPrices, setIncludeProductPrices] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<PlacementSetupCopyReport | null>(null);
  const [resumedReport, setResumedReport] = useState(false);
  const [reportStorageFailed, setReportStorageFailed] = useState(false);
  const [sourceChanged, setSourceChanged] = useState(false);
  const [sourceProof, setSourceProof] = useState<{ data: string; signature: string; failed: boolean } | null>(null);
  const modalId = useRef('');
  if (!modalId.current) modalId.current = `insignia-copy-dialog-${crypto.randomUUID()}`;
  const modal = useRef<HTMLElementTagNameMap['s-modal']>(null);
  const stageRoot = useRef<HTMLElement>(null);
  const changeButton = useRef<HTMLElementTagNameMap['s-button']>(null);
  const active = useRef(true);
  const opening = useRef(true);
  const dismissalRequested = useRef(false);
  const closed = useRef(false);
  const previousFocus = useRef(document.activeElement);

  useLayoutEffect(() => {
    const element = modal.current;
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
    if (loading || hydrating || !shown.current) return;
    const frame = requestAnimationFrame(() => {
      focusStage(modal.current, { preventScroll: true });
      stageRoot.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, hydrating]);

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
    const slow = shown.current
      ? undefined
      : setTimeout(() => start(!!currentSource && !isCopyableSource(currentSource)), openWithinMs);
    let showFirst = true;
    void ports
      .load(controller.signal)
      .then(async () => {
        if (!current) return;
        // Before the source is read: only this decides whether the picker may still open first.
        const scope = ports.scope();
        const earlier = scope ? readCopyReport(scope, ports.reportStorage) : null;
        const unfinished =
          earlier?.sourceId === (currentSource?.id ?? sourceId) &&
          !!earlier?.results.some(({ status }) => status === 'failed');
        // A choice already being made in the picker comes first.
        const resume = unfinished && !started.current;
        if (resume) start(true);
        let loaded = currentSource;
        if (!loaded && sourceId) {
          const [saved] = await ports.hydrate([sourceId], controller.signal);
          const inspected = saved?.product ? ports.inspect(saved.product) : null;
          if (!inspected || inspected.readiness === 'unavailable') throw new Error('Source setup unavailable');
          loaded = placementProductSchema.parse(inspected.product);
          if (current) {
            setSavedSource(loaded);
            setSavedLinks(inspected.links);
          }
        }
        if (!current || !loaded) return;
        if (resume) {
          setReport(earlier);
          setResumedReport(true);
        }
        showFirst = unfinished || !isCopyableSource(loaded);
      })
      .catch(() => {
        if (current) setLoadError(true);
      })
      .finally(() => {
        clearTimeout(timeout);
        clearTimeout(slow);
        if (!current) return;
        setLoading(false);
        start(showFirst);
      });
    return () => {
      current = false;
      clearTimeout(timeout);
      clearTimeout(slow);
      controller.abort();
    };
  }, [loadAttempt]);

  useEffect(() => {
    setSelectedViewIds(source?.views.map((view) => view.id) ?? []);
  }, [source?.id]);

  useEffect(() => {
    if (!targets.length || loading || loadError) return;
    const controller = new AbortController();
    let current = true;
    // Four products are read at a time.
    const timeout = setTimeout(() => controller.abort(), Math.max(10_000, targets.length * 300));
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
      current = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [targets, loading]);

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
  // Only `ready` products are written; the others are named, and left as they are.
  const ready: CopyTarget[] = [];
  const skipped: { target: CopyTarget; reason: CopyResultReason }[] = [];
  const unchecked: CopyTarget[] = [];
  for (const target of targets) {
    const product = targetById.get(target.id);
    const readiness = product ? ports.inspect(product).readiness : 'unavailable';
    if (target.id === source?.id) skipped.push({ target, reason: 'same-product' });
    else if (!product || readiness === 'unavailable') unchecked.push(target);
    else if (readiness === 'configured') skipped.push({ target: product, reason: 'target-has-views' });
    else ready.push(product);
  }
  const canCopy =
    !loading &&
    !hydrating &&
    !loadError &&
    !hydrationError &&
    !busy &&
    sourceValid &&
    sourceSignature.length > 0 &&
    chosenViews.length > 0 &&
    ready.length > 0;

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

  function show() {
    shown.current = true;
    opening.current = true;
    modal.current?.showOverlay();
  }

  /** Answers the press: Shopify's picker straight away, or this dialog when there is something to say first. */
  function start(showFirst: boolean) {
    if (!active.current || started.current) return;
    started.current = true;
    if (!showFirst) chooseProducts();
    // After "Try again" it is still open. Showing it once more would wait for a show event that never comes.
    else if (!shown.current) show();
  }

  /** Shopify's picker is a dialog of its own: this one steps aside for it and returns with the answer. */
  function chooseProducts() {
    if (busy || picking.current !== 'no') return;
    if (!shown.current) {
      void openPicker();
      return;
    }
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
      if (!active.current) return;
      // Nothing was chosen before either, so there is nothing to come back to.
      if (!products?.length && !targets.length && !report) {
        closeOnce();
        return;
      }
      pickCancelled.current = !products;
      if (products) {
        setReport(null);
        setResumedReport(false);
        readTargets(
          products.map(({ id, title, images }) => ({
            id,
            title,
            images: (images ?? []).flatMap(({ originalSrc }) => (originalSrc ? [{ url: originalSrc }] : [])),
          })),
        );
      }
    } catch {
      if (!active.current) return;
      pickCancelled.current = true;
      setPickFailed(true);
    }
    picking.current = 'no';
    show();
  }

  /** Reads what each chosen product has now; views and prices stay as chosen. */
  function readTargets(next: CopyTarget[]) {
    setSnapshots([]);
    setHydrating(next.length > 0);
    setHydrationError(false);
    setSourceChanged(false);
    setTargets(next);
  }

  async function copyTo(targetSelection: readonly string[], retry = false) {
    const copyViewIds = retry && report ? report.selectedViewIds : selectedViewIds;
    const copyMethods = retry && report ? report.includeMethods : true;
    const copyPrices = retry && report ? report.includeProductPrices : includeProductPrices;
    if (busy || !source || !sourceValid || !copyViewIds.length || !targetSelection.length) return;
    if (!sourceSignature || (retry && report?.sourceSignature !== sourceSignature)) {
      setSourceChanged(true);
      return;
    }
    setBusy(true);
    setSourceChanged(false);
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
      for (const id of targetSelection) {
        const prior = results.findIndex((result) => result.targetId === id);
        const title = targetById.get(id)?.title ?? results[prior]?.title ?? id;
        let result: PlacementSetupCopyTargetResult;
        try {
          // Read again right before writing: a setup made since the review is never copied over.
          const [snapshot] = await ports.hydrate([id], AbortSignal.timeout(10_000));
          const target = snapshot?.product && ports.inspect(snapshot.product);
          const copied =
            target?.readiness === 'ready'
              ? copyPlacementSetup(source, target.product, {
                  selectedViewIds: copyViewIds,
                  includeMethods: copyMethods,
                  includePrices: copyPrices,
                  ...(sourceLinks ? { sourceLinks } : {}),
                  ...(target.links ? { targetLinks: target.links } : {}),
                  defaultSizeName: translateUi('editor:placementWorkflowPreview.defaultNames.standardSize'),
                })
              : null;
          if (!copied) {
            result =
              target?.readiness === 'configured'
                ? { targetId: id, title, status: 'already-configured', reason: 'target-has-views' }
                : { targetId: id, title, status: 'failed', reason: 'target-state-unavailable' };
          } else if (copied.kind === 'error') {
            result = {
              targetId: id,
              title,
              status: copied.reason === 'id-collision' ? 'failed' : 'blocked',
              reason: copied.reason,
            };
          } else {
            await ports.save(
              copied.product,
              {
                sourceSignature,
                selectedViewIds: [...copyViewIds],
                includeMethods: copyMethods,
                includePrices: copyPrices,
              },
              copied.links,
            );
            result = {
              targetId: id,
              title,
              status: 'copied',
              reason: 'copied',
              summary: copied.summary,
            };
            setCatalogRevision((revision) => revision + 1);
          }
        } catch (error) {
          result = {
            targetId: id,
            title,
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
    ? resumedReport && hasUncopied
      ? translateUi('editor:placementSetupCopyDialog.previousCopyResults')
      : hasCopied
        ? hasUncopied
          ? translateUi('editor:placementSetupCopyDialog.headings.someProductsNeedAttention')
          : translateUi('editor:placementSetupCopyDialog.headings.setupCopied')
        : translateUi('editor:placementSetupCopyDialog.headings.copyNeedsAttention')
    : translateUi('editor:placementSetupCopyDialog.headings.copySetupToProducts');
  const sourceUnusable = loading || loadError || !sourceValid;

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

  function namedProducts(products: { target: CopyTarget; reason?: CopyResultReason }[]) {
    const list = (
      <div class="placement-setup-copy__named">
        {products.map(({ target, reason }) => (
          <div key={target.id}>
            <s-text type="strong">{productLabel(target.id, target.title)}</s-text>
            {reason && <s-text color="subdued">{resultMessage(reason, translateUi)}</s-text>}
          </div>
        ))}
      </div>
    );
    return products.length <= 3 ? (
      list
    ) : (
      <CopyProductDetails summary={translateUi('editor:placementSetupCopyDialog.skipped.show')}>
        {list}
      </CopyProductDetails>
    );
  }

  function notCopied() {
    const counted = (count: number) => ({
      count,
      formattedCount: new Intl.NumberFormat(formatLocale).format(count),
    });
    return (
      <>
        {ready.length === 0 && (
          <s-text type="strong">{translateUi('editor:placementSetupCopyDialog.skipped.nothingToCopyTo')}</s-text>
        )}
        {unchecked.length > 0 && (
          <s-banner
            tone="warning"
            heading={translateUi('editor:placementSetupCopyDialog.skipped.unchecked', counted(unchecked.length))}
          >
            {namedProducts(unchecked.map((target) => ({ target })))}
            <s-button slot="secondary-actions" disabled={busy} onClick={() => readTargets([...targets])}>
              {translateUi('editor:placementSetupCopyDialog.tryAgain')}
            </s-button>
          </s-banner>
        )}
        {skipped.length > 0 && (
          <s-banner
            tone="info"
            heading={translateUi('editor:placementSetupCopyDialog.skipped.heading', counted(skipped.length))}
          >
            {namedProducts(skipped)}
          </s-banner>
        )}
      </>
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
        if (pickCancelled.current) {
          pickCancelled.current = false;
          changeButton.current?.focus();
          if (document.activeElement === changeButton.current) return;
        }
        focusStage(modal.current);
      }}
      onAfterHide={() => {
        if (!active.current) return;
        shown.current = false;
        if (picking.current !== 'no') {
          if (picking.current === 'hiding') void openPicker();
          return;
        }
        if (busy) {
          // Keep a running copy visible if Escape or the native close control dismisses it.
          show();
          return;
        }
        if (!opening.current) closeOnce();
      }}
    >
      <div class="placement-setup-copy" aria-busy={loading || hydrating || busy}>
        {loading || (hydrating && !loadError) ? (
          <div class="placement-setup-copy__loading" role="status">
            <s-spinner
              size="base"
              accessibilityLabel={translateUi('editor:placementSetupCopyDialog.loadingProducts')}
            />
          </div>
        ) : !source || loadError || hydrationError ? (
          <s-banner tone="critical" heading={translateUi('editor:placementSetupCopyDialog.productsCouldNotBeLoaded')}>
            <s-button
              onClick={() => {
                if (source && !loadError) return readTargets([...targets]);
                // With no products chosen yet, the picker opens once the source can be read.
                started.current = targets.length > 0;
                setLoadAttempt((attempt) => attempt + 1);
              }}
            >
              {translateUi('editor:placementSetupCopyDialog.tryAgain')}
            </s-button>
          </s-banner>
        ) : (
          <section
            ref={stageRoot}
            tabIndex={-1}
            data-copy-stage
            class="placement-setup-copy__stage"
            aria-label={heading}
          >
            {pickFailed && (
              <s-banner tone="warning">
                {translateUi('editor:placementSetupCopyDialog.selection.pickerFailed')}
              </s-banner>
            )}
            {!showResultsOnly && !sourceValid && (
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
            {!showResultsOnly && sourceValid && !targets.length && !pickFailed && (
              <s-text>{translateUi('editor:placementSetupCopyDialog.chooseAtLeastOneDestinationProduct')}</s-text>
            )}
            {!showResultsOnly && sourceValid && targets.length > 0 && (
              <div class="placement-setup-copy__review">
                {notCopied()}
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
                  {ready.length > 0 && (
                    <PlacementCopyDestinations
                      products={ready.map((product) => ({
                        ...product,
                        title: productLabel(product.id, product.title),
                      }))}
                      total={ready.length}
                    />
                  )}
                </PlacementSetupCopyReview>
                {sourceChanged && (
                  <s-banner tone="critical">
                    {translateUi(
                      'editor:placementSetupCopyDialog.theSourceSetupHasChangedOrCanTBeVerifiedStartANewCopyForTheRemainingProducts',
                    )}
                  </s-banner>
                )}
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
                      readTargets([...targets]);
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
      {(showResultsOnly || !sourceUnusable) && (
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={busy || (!showResultsOnly && targets.length > 0 && !canCopy)}
          loading={busy}
          onClick={() => {
            if (showResultsOnly) close();
            else if (targets.length) void copyTo(ready.map(({ id }) => id));
            else chooseProducts();
          }}
        >
          {showResultsOnly
            ? translateUi('common:actions.close')
            : targets.length
              ? translateUi('editor:placementSetupCopyDialog.actions.copyTo', {
                  count: ready.length,
                  formattedCount: new Intl.NumberFormat(formatLocale).format(ready.length),
                })
              : translateUi(
                  pickFailed
                    ? 'editor:placementSetupCopyDialog.tryAgain'
                    : 'editor:placementSetupCopyDialog.selection.chooseProducts',
                )}
        </s-button>
      )}
      {(!showResultsOnly || resumedReport) && (
        <s-button
          ref={changeButton}
          slot="secondary-actions"
          disabled={busy}
          onClick={!showResultsOnly && (sourceUnusable || !targets.length) ? close : chooseProducts}
        >
          {showResultsOnly
            ? translateUi('editor:placementSetupCopyDialog.selection.chooseProducts')
            : sourceUnusable || !targets.length
              ? translateUi('common:actions.cancel')
              : translateUi('editor:placementSetupCopyDialog.selection.changeProducts')}
        </s-button>
      )}
    </s-modal>
  );
}
