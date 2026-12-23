import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks';
import AdminActionChip from '../components/AdminActionChip';
import AdminIndexToolbar, { AdminFilterChip } from '../components/AdminIndexToolbar';
import AdminResourceName from '../components/AdminResourceName';
import AdminResourceTable, {
  ResourceTableBody,
  ResourceTableCell,
  ResourceTableHead,
  ResourceTableHeader,
  ResourceTableRow,
} from '../components/AdminResourceTable';
import AdminValueSummary from '../components/AdminValueSummary';
import CustomerPreviewFix from '../components/CustomerPreviewFix';
import ProductsTableSkeleton from '../components/ProductsTableSkeleton';
import type { CustomerPreviewFailure } from '../placement/placement-customer-preview.mts';
import { useAdminLocale, withAdminLocale } from '../shared/admin-i18n';
import { useAdminPageReady } from '../shared/admin-page-ready';
import { authenticatedJson } from '../shared/admin-request';
import type { CatalogProduct } from '../shared/admin-view';
import { createShopifyProduct } from '../shared/create-product.ts';
import { withEmbeddedContext } from '../shared/embedded-context.ts';
import { chooseFreeProduct as chooseFreeProductFor } from '../shared/free-product-choice';
import { productConfigurationCsv, productVariantCount } from '../shared/product-configuration-export';
import { productNumber } from '../shared/product-number.ts';
import {
  isProductCursor,
  isProductCursorStack,
  productConfigHref,
  productCursorTrail,
} from '../shared/products-return-path';
import { showAfterDialog } from '../shared/scroll-in-page.ts';
import { useMonthlyBilling } from '../shared/use-monthly-billing.js';
import type { SetupNotRemoved, SetupToRemove } from './product-setup-removal.ts';
import {
  type ConfigurationFilter,
  initialProductsState,
  type ProductPage,
  productsReducer,
} from './products-overview-state';
import RemoveSetupDialog, { RemovalResult } from './remove-setup.tsx';
import { installSelectedProductActions } from './selected-product-actions';
import { customerPreviewProblem } from './selected-product-notices.ts';

type ProductPicker = (options: {
  type: 'product';
  action: 'select';
  multiple: false;
  filter: { variants: false; hidden: true; archived: false; query: string };
}) => Promise<{ id: string }[] | undefined>;
type Bridge = { shopify?: { resourcePicker?: ProductPicker } };

type ConfigurationState = 'draft' | 'published' | 'unavailable';
function configurationState(product: CatalogProduct): ConfigurationState {
  const state: unknown = product.configurationSummary?.state;
  return state === 'draft' || state === 'published' ? state : 'unavailable';
}
function isConfigurationFilter(value: string): value is ConfigurationFilter {
  return value === 'all' || value === 'draft' || value === 'published';
}

/** A take-off goes on after the merchant stops the removal, usually for some seconds; the list is read again until it ends. */
const TAKE_OFF_READ_MS = 5_000;
const TAKE_OFF_READS = 36;

function ProductsOverview({ monthlyBilling = false }: { monthlyBilling?: boolean }) {
  const billing = useMonthlyBilling(monthlyBilling);
  const [freeChoiceStatus, setFreeChoiceStatus] = useState<'idle' | 'saving' | 'saved' | 'owner' | 'error'>('idle');
  const freeChoiceBusy = useRef(false);
  const productionTools = useRef(billing.productionTools);
  productionTools.current = billing.productionTools;
  const { t, formatLocale } = useAdminLocale();
  const [flow, dispatch] = useReducer(productsReducer, undefined, initialProductsState);
  const { catalog: state, configurationFilter, search, appliedSearch, cursors, selectedIds, selectionNotice } = flow;
  const numberFormat = new Intl.NumberFormat(formatLocale);
  const configurationLabels = {
    draft: t('products:configuration.draft'),
    published: t('products:configuration.published'),
    unavailable: t('products:configuration.unavailable'),
  };
  const shopifyStatusLabels = {
    ACTIVE: t('products:shopifyStatus.active'),
    ARCHIVED: t('products:shopifyStatus.archived'),
    DRAFT: t('products:shopifyStatus.draft'),
    UNLISTED: t('products:shopifyStatus.unlisted'),
  };
  const configurationRef = useRef<ConfigurationFilter>('all');
  const [removing, setRemoving] = useState<SetupToRemove[] | null>(null);
  const [removal, setRemoval] = useState<{ total: number; notRemoved: SetupNotRemoved[] } | null>(null);
  const removalNotice = useRef<HTMLDivElement>(null);
  const removalShown = !!removal && !removing;
  useEffect(() => {
    // The button that opened the dialog went with the selection.
    if (removalShown) return showAfterDialog(() => removalNotice.current);
  }, [removalShown]);
  const [setupCopyAvailable, setSetupCopyAvailable] = useState(false);
  const [picker, setPicker] = useState<'unavailable' | 'idle' | 'picking' | 'failed'>('unavailable');
  const activePicker = useRef(false);
  const [creation, setCreation] = useState<'idle' | 'creating' | 'created' | 'failed'>('idle');
  const activeCreation = useRef(false);
  useEffect(() => {
    if (typeof (window as unknown as Bridge).shopify?.resourcePicker === 'function') setPicker('idle');
  }, []);
  useEffect(() => {
    let disposeActions: (() => void) | undefined;
    if (document.documentElement.dataset.previewSetupCopy === 'true') setSetupCopyAvailable(true);
    else {
      try {
        disposeActions = installSelectedProductActions(() => productionTools.current);
        setSetupCopyAvailable(true);
      } catch {
        setSetupCopyAvailable(false);
      }
    }
    const previewError = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (detail && typeof detail === 'object' && 'reason' in detail) {
        dispatch({ type: 'selection-notice', reason: detail.reason as CustomerPreviewFailure });
      }
    };
    document.addEventListener('insignia:customer-preview-error', previewError);
    return () => {
      document.removeEventListener('insignia:customer-preview-error', previewError);
      disposeActions?.();
    };
  }, []);
  const selectionControl = useRef<HTMLElementTagNameMap['s-checkbox']>(null);
  const bulkSelectionControl = useRef<HTMLElementTagNameMap['s-checkbox']>(null);
  const focusSelection = useRef(false);
  const sequence = useRef(0);
  function clearSelection() {
    dispatch({ type: 'selection-cleared' });
  }
  function changeSelection(ids: string[]) {
    dispatch({ type: 'selection-changed', ids });
  }
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeRequest = useRef<AbortController | null>(null);
  function cancelSearch() {
    clearTimeout(searchTimer.current);
    activeRequest.current?.abort();
    sequence.current++;
  }
  function changeSearch(value: string) {
    cancelSearch();
    dispatch({ type: 'search-typed', value, request: sequence.current });
    searchTimer.current = setTimeout(() => void load(value.trim(), [null]), 300);
  }
  function submitSearch(value: string) {
    cancelSearch();
    void load(value.trim(), [null]);
  }
  useAdminPageReady(state.kind !== 'loading');
  function changeConfigurationFilter(value: ConfigurationFilter, refresh = true) {
    configurationRef.current = value;
    clearSelection();
    dispatch({ type: 'filter-changed', value });
    document
      .getElementById('products-index-filters')
      ?.dispatchEvent(Object.assign(new Event('command'), { command: '--hide' }));
    const url = new URL(location.href);
    if (value === 'all') url.searchParams.delete('configuration');
    else url.searchParams.set('configuration', value);
    history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    if (refresh) void load(search.trim(), [null]);
  }
  function showAllProducts() {
    changeConfigurationFilter('all', false);
    void load('', [null]);
    document.getElementById('products-index-query')?.focus({ preventScroll: true });
  }
  async function readPage(query: string, pages: (string | null)[], signal: AbortSignal, fresh = false) {
    const params = new URLSearchParams({
      q: query,
      configuration: configurationRef.current === 'all' ? 'configured' : configurationRef.current,
    });
    const cursor = pages[pages.length - 1];
    if (cursor) params.set('cursor', cursor);
    const page = await authenticatedJson<ProductPage>(`/api/admin/products?${params}`, { signal }, fresh);
    if (page.products.some((product) => !productNumber(product.id))) throw new Error('Invalid product response');
    return page;
  }
  async function load(query: string, pages: (string | null)[], fresh = false, select: string[] = []) {
    clearTimeout(searchTimer.current);
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    clearSelection();
    const request = ++sequence.current;
    dispatch({ type: 'read-started', query, cursors: pages, request });
    const url = new URL(location.href);
    url.searchParams.delete('id_token');
    url.searchParams.delete('trail');
    if (query) url.searchParams.set('q', query);
    else url.searchParams.delete('q');
    const activeCursor = pages[pages.length - 1];
    if (activeCursor) url.searchParams.set('cursor', activeCursor);
    else url.searchParams.delete('cursor');
    history.replaceState({ ...history.state, insigniaProductCursors: pages }, '', url.pathname + url.search + url.hash);
    try {
      const page = await readPage(query, pages, controller.signal, fresh);
      if (request !== sequence.current) return;
      dispatch({ type: 'read-succeeded', page, request });
      if (select.length) changeSelection(select);
    } catch (error) {
      if (request !== sequence.current || controller.signal.aborted) return;
      const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : null;
      dispatch({ type: 'read-failed', denied: status === 401 || status === 403, request });
    }
  }
  useEffect(() => {
    const restore = (): void => {
      const url = new URL(location.href);
      const query = (url.searchParams.get('q') ?? '').slice(0, 100).trim();
      const filter = url.searchParams.get('configuration') ?? 'all';
      changeConfigurationFilter(isConfigurationFilter(filter) ? filter : 'all', false);
      const cursor = url.searchParams.get('cursor');
      const stored: unknown = history.state;
      const stack =
        stored && typeof stored === 'object' && 'insigniaProductCursors' in stored
          ? stored.insigniaProductCursors
          : null;
      const restored = isProductCursorStack(stack) && stack.at(-1) === cursor ? stack : null;
      const trail = productCursorTrail(url.searchParams.getAll('trail'), cursor);
      const pages = isProductCursor(cursor) ? (restored ?? (trail ? [null, ...trail] : [cursor])) : [null];
      void load(query, pages);
    };
    restore();
    const clear = () => {
      cancelSearch();
      clearSelection();
      dispatch({ type: 'page-hidden', request: sequence.current });
    };
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // A page restored by Back still holds the pick or creation that left it.
      activePicker.current = false;
      setPicker((value) => (value === 'picking' ? 'idle' : value));
      activeCreation.current = false;
      setCreation((value) => (value === 'creating' ? 'idle' : value));
      restore();
    };
    window.addEventListener('pagehide', clear);
    window.addEventListener('pageshow', show);
    return () => {
      cancelSearch();
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', show);
    };
  }, []);
  const loading = state.kind === 'loading';
  const page = state.kind === 'ready' || state.kind === 'loading' ? state.page : null;
  const hasCursor = cursors[cursors.length - 1] !== null;
  const queryActive = appliedSearch !== '' || configurationFilter !== 'all';
  const hasUnknownPreviousPages = cursors[0] !== null;
  const visible = page?.products ?? [];
  const selected = visible.filter((product) => selectedIds.includes(product.id));
  const allSelected = visible.length > 0 && selected.length === visible.length;
  const someSelected = selected.length > 0 && !allSelected;
  useLayoutEffect(() => {
    if (!focusSelection.current) return;
    focusSelection.current = false;
    (selected.length > 0 ? bulkSelectionControl.current : selectionControl.current)?.focus();
  }, [selected.length]);
  function clearSelectionAndFocus() {
    focusSelection.current = true;
    clearSelection();
  }
  function togglePageSelection() {
    focusSelection.current = true;
    changeSelection(allSelected ? [] : visible.map((product) => product.id));
  }
  function previewSelectedProduct() {
    const product = selected.length === 1 ? selected[0] : undefined;
    if (!setupCopyAvailable || !product) return;
    dispatch({ type: 'selection-notice', reason: null });
    document.dispatchEvent(new CustomEvent('insignia:preview-product', { detail: { productId: product.id } }));
  }
  function downloadSummary() {
    if (!selected.length) return;
    dispatch({ type: 'selection-notice', reason: null });
    try {
      const url = URL.createObjectURL(
        new Blob([productConfigurationCsv(selected)], { type: 'text/csv;charset=utf-8' }),
      );
      const link = document.createElement('a');
      try {
        link.href = url;
        link.download = `products-configuration-${new Date().toISOString().replaceAll(':', '-')}.csv`;
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        // Allow the browser to consume the object URL before releasing it.
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      dispatch({ type: 'selection-notice', reason: 'summary-download-failed' });
    }
  }
  async function chooseFreeProduct() {
    const expectedProductId = billing.view?.freeProductId;
    const id = selected.length === 1 ? productNumber(selected[0]!.id) : null;
    if (!id || expectedProductId === undefined || billing.refreshing || freeChoiceBusy.current) return;
    freeChoiceBusy.current = true;
    let chosen = false;
    setFreeChoiceStatus('saving');
    try {
      const result = await chooseFreeProductFor(id, expectedProductId);
      if (result === 'owner-required') {
        setFreeChoiceStatus('owner');
        return;
      }
      if (result === 'changed') throw new Error('Free product changed');
      document
        .getElementById('choose-free-product-modal')
        ?.dispatchEvent(Object.assign(new Event('command'), { command: '--hide' }));
      chosen = true;
      setFreeChoiceStatus('saved');
    } catch {
      setFreeChoiceStatus('error');
    } finally {
      billing.refresh(chosen ? { freeProductId: id, freeProductDeleted: false } : undefined);
      freeChoiceBusy.current = false;
    }
  }
  async function configureProduct() {
    const bridge = (window as unknown as Bridge).shopify;
    if (!bridge?.resourcePicker || activePicker.current) return;
    activePicker.current = true;
    setPicker('picking');
    try {
      // No `draft` filter: draft products are listed, with Shopify's Draft badge. Gift cards can't be customized.
      const selected = await bridge.resourcePicker({
        type: 'product',
        action: 'select',
        multiple: false,
        filter: { variants: false, hidden: true, archived: false, query: 'gift_card:false' },
      });
      if (selected) {
        const id = productNumber(selected[0]?.id ?? '');
        if (!id) throw new Error('Invalid product selection');
        location.assign(withEmbeddedContext(productConfigHref(id), location.href));
        return; // Stays busy until the page has left.
      }
      setPicker('idle');
    } catch {
      setPicker('failed');
    }
    activePicker.current = false;
  }
  async function addProduct() {
    if (activeCreation.current) return;
    activeCreation.current = true;
    setCreation('creating');
    try {
      const created = await createShopifyProduct();
      if (created?.number) {
        location.assign(withEmbeddedContext(productConfigHref(created.number), location.href));
        return; // Stays busy until the page has left.
      }
      setCreation(created ? 'created' : 'idle');
    } catch {
      setCreation('failed');
    }
    activeCreation.current = false;
  }
  const noProducts =
    state.kind === 'ready' && page?.products.length === 0 && !page.nextCursor && !hasCursor && !queryActive;
  const canConfigure = picker !== 'unavailable' && billing.view?.newActionsAllowed !== false;
  const searchEmpty =
    state.kind === 'ready' &&
    page?.products.length === 0 &&
    !page.nextCursor &&
    !hasCursor &&
    appliedSearch !== '' &&
    canConfigure;
  const configureButton = (
    <s-button
      slot="primary-action"
      variant="primary"
      loading={picker === 'picking'}
      disabled={picker === 'picking'}
      onClick={() => void configureProduct()}
    >
      {t('home:products.configure')}
    </s-button>
  );
  const canChooseFreeProduct =
    billing.view?.freeProductId !== undefined &&
    selected.length === 1 &&
    ['draft', 'published'].includes(configurationState(selected[0]!)) &&
    productNumber(selected[0]!.id) !== billing.view.freeProductId;

  const canCopySetup = setupCopyAvailable && selected.length === 1;
  const canPreview = canCopySetup && !selected[0]?.isGiftCard;
  function copySetupToProducts() {
    const product = selected[0];
    if (!billing.productionTools || !canCopySetup || !product) return;
    document.dispatchEvent(new CustomEvent('insignia:copy-product-setup', { detail: { productId: product.id } }));
  }
  useEffect(() => {
    const refreshed = (): void => void load(appliedSearch, cursors);
    document.addEventListener('insignia:product-setups-copied', refreshed);
    return () => document.removeEventListener('insignia:product-setups-copied', refreshed);
  }, [appliedSearch, cursors]);
  const removable = selected.length > 0 && selected.every((product) => product.configurationSummary?.draftVersion);
  function askRemoval() {
    setRemoval(null);
    setRemoving(
      selected.map(({ id, title, configurationSummary }) => ({
        id,
        title,
        draftVersion: configurationSummary?.draftVersion ?? '',
        live: configurationSummary?.inEffect === true,
      })),
    );
  }
  /** The list as it is searched and paged now: a removal can finish after its dialog closed. */
  const reload = useRef<(select: string[]) => void>(() => {});
  reload.current = (select) => void load(appliedSearch, cursors, true, select);
  /** Products whose customization the server may still be taking off after their removal ended. */
  const [unsettled, setUnsettled] = useState<string[]>([]);
  const readsLeft = useRef(0);
  const isUnsettled = ({ id, status, configurationSummary }: ProductPage['products'][number]) =>
    unsettled.includes(id) && (configurationSummary?.inEffect === true || status === 'DRAFT');
  const settling = visible.some(isUnsettled);
  const refreshRows = useRef(async (_signal: AbortSignal) => {});
  refreshRows.current = async (signal) => {
    if (state.kind !== 'ready') return;
    readsLeft.current--;
    const request = sequence.current;
    const page = await readPage(appliedSearch, cursors, signal);
    // A search, filter or other page meanwhile has its own read.
    if (request !== sequence.current || signal.aborted) return;
    dispatch({ type: 'rows-refreshed', page, request });
    if (!page.products.some(isUnsettled)) setUnsettled([]);
  };
  useEffect(() => {
    if (!settling) return;
    const controller = new AbortController();
    let reading = false;
    const timer = setInterval(() => {
      if (reading || readsLeft.current <= 0 || document.visibilityState !== 'visible') return;
      reading = true;
      void refreshRows
        .current(controller.signal)
        // The rows stay as they are; the next read tries again.
        .catch(() => {})
        .finally(() => {
          reading = false;
        });
    }, TAKE_OFF_READ_MS);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [settling]);
  const selectionBar = (
    <div class="resource-selection-bar">
      <div class="resource-selection-summary">
        <s-checkbox
          ref={bulkSelectionControl}
          accessibilityLabel={t('products:actions.selectAllShown')}
          checked={allSelected}
          indeterminate={someSelected}
          onChange={togglePageSelection}
        />
        <span class="resource-selection-count">
          {t('products:selection.selected', {
            count: selected.length,
            formattedCount: numberFormat.format(selected.length),
          })}
        </span>
      </div>
      <div class="resource-selection-actions resource-selection-desktop">
        {canCopySetup && billing.productionTools && (
          <AdminActionChip
            accessibilityLabel={t('editor:placementWorkflowPreview.copySetupToProducts')}
            onClick={copySetupToProducts}
          >
            {t('editor:placementWorkflowPreview.copySetupToProducts')}
          </AdminActionChip>
        )}
        {canCopySetup && billing.productionToolsUpgrade && (
          <AdminActionChip
            accessibilityLabel={t('editor:placementWorkflowPreview.copySetupToProductsProOnly')}
            disabled
          >
            {t('editor:placementWorkflowPreview.copySetupToProductsProOnly')}
          </AdminActionChip>
        )}
        {canChooseFreeProduct && (
          <s-button commandFor="choose-free-product-modal" command="--show">
            {t('products:freeProduct.choose')}
          </s-button>
        )}
        <AdminActionChip accessibilityLabel={t('products:actions.downloadSummary')} onClick={downloadSummary}>
          {t('products:actions.downloadSummary')}
        </AdminActionChip>
        {canPreview && (
          <AdminActionChip accessibilityLabel={t('products:actions.previewInStore')} onClick={previewSelectedProduct}>
            {t('products:actions.previewInStore')}
          </AdminActionChip>
        )}
        {removable && (
          <AdminActionChip accessibilityLabel={t('products:removeSetup.action')} onClick={askRemoval}>
            {t('products:removeSetup.action')}
          </AdminActionChip>
        )}
      </div>
      <div class="resource-selection-actions resource-selection-mobile">
        <AdminActionChip
          accessibilityLabel={t('products:actions.selectionActions')}
          icon="menu-horizontal"
          iconOnly
          commandFor="products-mobile-selection-actions"
        />
        <s-menu id="products-mobile-selection-actions" accessibilityLabel={t('products:actions.selectionActions')}>
          {canCopySetup && billing.productionTools && (
            <s-button onClick={copySetupToProducts}>
              {t('editor:placementWorkflowPreview.copySetupToProducts')}
            </s-button>
          )}
          {canCopySetup && billing.productionToolsUpgrade && (
            <s-button disabled>{t('editor:placementWorkflowPreview.copySetupToProductsProOnly')}</s-button>
          )}
          {canChooseFreeProduct && (
            <s-button commandFor="choose-free-product-modal" command="--show">
              {t('products:freeProduct.choose')}
            </s-button>
          )}
          <s-button onClick={downloadSummary}>{t('products:actions.downloadSummary')}</s-button>
          {canPreview && <s-button onClick={previewSelectedProduct}>{t('products:actions.previewInStore')}</s-button>}
          {removable && (
            <s-button tone="critical" onClick={askRemoval}>
              {t('products:removeSetup.action')}
            </s-button>
          )}
        </s-menu>
      </div>
      <div class="resource-selection-clear">
        <s-button
          icon="x"
          variant="tertiary"
          accessibilityLabel={t('products:actions.clearSelection')}
          onClick={clearSelectionAndFocus}
        />
      </div>
    </div>
  );
  return (
    <s-page heading={t('products:pageTitle')} inlineSize="large">
      <s-button slot="secondary-actions" href="shopify://admin/products" target="_top">
        {t('products:actions.viewInShopify')}
      </s-button>
      {canConfigure && (!loading || page) && !noProducts && !searchEmpty && configureButton}
      {picker === 'failed' && <s-banner tone="warning">{t('products:errors.selectionFailed')}</s-banner>}
      {creation === 'failed' && <s-banner tone="warning">{t('home:products.creationFailed')}</s-banner>}
      {creation === 'created' && <s-banner tone="success">{t('products:empty.productAdded')}</s-banner>}
      {billing.view?.freeProductDeleted === true && (
        <s-banner tone="info">{t('products:freeProduct.deleted')}</s-banner>
      )}
      {freeChoiceStatus === 'saved' && <s-banner tone="success">{t('products:freeProduct.saved')}</s-banner>}
      {removing && (
        <RemoveSetupDialog
          products={removing}
          freeProduct={removing.find(({ id }) => productNumber(id) === billing.view?.freeProductId)?.title}
          onClose={() => setRemoving(null)}
          onFinished={(notRemoved) => {
            setRemoval({ total: removing.length, notRemoved });
            // What went wrong stays in the dialog until it is closed.
            if (!notRemoved.length) setRemoving((current) => (current === removing ? null : current));
            const open = notRemoved.filter(({ problem }) => problem === 'stopped');
            if (open.length) {
              readsLeft.current = TAKE_OFF_READS;
              setUnsettled((current) => [...new Set([...current, ...open.map(({ product }) => product.id)])]);
            }
            reload.current(notRemoved.map(({ product }) => product.id));
          }}
        />
      )}
      {removal && removalShown && (
        <div ref={removalNotice} tabIndex={-1}>
          <s-banner
            tone={removal.notRemoved.length ? 'warning' : 'success'}
            dismissible
            onDismiss={() => setRemoval(null)}
          >
            <RemovalResult {...removal} />
          </s-banner>
        </div>
      )}
      <s-modal id="choose-free-product-modal" heading={t('products:freeProduct.choose')}>
        <s-paragraph>{t('products:freeProduct.explanation')}</s-paragraph>
        {freeChoiceStatus === 'error' && <s-banner tone="critical">{t('products:freeProduct.failed')}</s-banner>}
        {freeChoiceStatus === 'owner' && <s-banner tone="critical">{t('products:freeProduct.ownerRequired')}</s-banner>}
        <s-button slot="secondary-actions" commandFor="choose-free-product-modal" command="--hide">
          {t('common:actions.cancel')}
        </s-button>
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={!canChooseFreeProduct || billing.refreshing || freeChoiceStatus === 'saving'}
          onClick={() => void chooseFreeProduct()}
        >
          {t('products:freeProduct.confirm')}
        </s-button>
      </s-modal>
      <s-box padding="none" accessibilityRole="region" accessibilityLabel={t('products:table.region')}>
        <s-box paddingBlock="small">
          <AdminIndexToolbar
            id="products-index"
            label={t('products:search')}
            value={search}
            maxLength={100}
            onInput={changeSearch}
            onSubmit={submitSearch}
            loading={loading}
            resultStatus={
              page
                ? t('products:results.shown', {
                    count: visible.length,
                    formattedCount: numberFormat.format(visible.length),
                  })
                : undefined
            }
            filter={{
              label: t('products:filter.products'),
              count: configurationFilter === 'all' ? 0 : 1,
              content: (
                <s-choice-list
                  label={t('products:filter.configurationOnPage')}
                  name="products-configuration"
                  onChange={(event) => {
                    const value = event.currentTarget.values[0];
                    if (value && isConfigurationFilter(value)) changeConfigurationFilter(value);
                  }}
                >
                  <s-choice value="all" selected={configurationFilter === 'all'}>
                    {t('products:configuration.all')}
                  </s-choice>
                  {(['draft', 'published'] as const).map((value) => (
                    <s-choice key={value} value={value} selected={configurationFilter === value}>
                      {configurationLabels[value]}
                    </s-choice>
                  ))}
                </s-choice-list>
              ),
            }}
            appliedFilters={
              configurationFilter !== 'all' && (
                <AdminFilterChip
                  toolbarId="products-index"
                  label={t('products:filter.editConfiguration')}
                  onRemove={() => changeConfigurationFilter('all')}
                >
                  {t('products:filter.onThisPage', { configuration: configurationLabels[configurationFilter] })}
                </AdminFilterChip>
              )
            }
          />
          {selectionNotice && (
            <div role="status">
              <s-text>
                {selectionNotice === 'summary-download-failed'
                  ? t('products:errors.summaryDownloadFailed')
                  : customerPreviewProblem(selectionNotice, t)}
              </s-text>
              {selectionNotice !== 'summary-download-failed' && <CustomerPreviewFix reason={selectionNotice} />}
            </div>
          )}
        </s-box>
        {loading && !page && (
          <s-box padding="base">
            <ProductsTableSkeleton />
          </s-box>
        )}
        {state.kind === 'error' && (
          <s-box padding="base">
            <s-banner tone="critical" heading={t('products:errors.loadHeading')}>
              <s-stack gap="base">
                <s-paragraph>
                  {state.denied ? t('products:errors.access') : t('products:errors.unavailable')}
                </s-paragraph>
                <s-button onClick={() => void load(appliedSearch, cursors, true)}>{t('common:actions.retry')}</s-button>
              </s-stack>
            </s-banner>
          </s-box>
        )}
        {page && (page.products.length > 0 || cursors.length > 1 || !!page.nextCursor) && (
          <AdminResourceTable
            pinPrimaryColumn
            label={t('products:table.columns')}
            selection={selectionBar}
            selectionActive={selected.length > 0}
            loading={loading}
            paginate={cursors.length > 1 || !!page.nextCursor}
            hasPreviousPage={cursors.length > 1}
            hasNextPage={!!page.nextCursor}
            onPreviousPage={(): void => void load(appliedSearch, cursors.slice(0, -1))}
            onNextPage={(): void => {
              if (page.nextCursor) void load(appliedSearch, [...cursors, page.nextCursor]);
            }}
          >
            <ResourceTableHead>
              <ResourceTableHeader label={t('products:table.product')}>
                <s-grid gridTemplateColumns="20px minmax(0, 1fr)" gap="small" alignItems="center">
                  <s-checkbox
                    ref={selectionControl}
                    accessibilityLabel={t('products:actions.selectAllShown')}
                    checked={allSelected}
                    indeterminate={someSelected}
                    disabled={loading || !visible.length}
                    onChange={togglePageSelection}
                  />
                  <s-text>{t('products:table.product')}</s-text>
                </s-grid>
              </ResourceTableHeader>
              <ResourceTableHeader>{t('products:table.configuration')}</ResourceTableHeader>
              <ResourceTableHeader>{t('products:table.methods')}</ResourceTableHeader>
              <ResourceTableHeader>{t('products:table.printLocations')}</ResourceTableHeader>
              <ResourceTableHeader format="numeric">{t('products:table.variants')}</ResourceTableHeader>
            </ResourceTableHead>
            <ResourceTableBody>
              {visible.map((product) => {
                const id = productNumber(product.id);
                const variantCount = productVariantCount(product);
                const configuration = configurationState(product);
                const { status } = product;
                const freeProductId = billing.view?.freeProductId;
                // On Free customers can buy only the chosen product with customization (spec §6.6).
                const notForSale =
                  configuration === 'published' &&
                  billing.view?.plan?.monthlyAmount === '0.00' &&
                  freeProductId !== undefined &&
                  id !== freeProductId;
                const shopifyStatus =
                  status === 'ACTIVE' || status === 'ARCHIVED' || status === 'DRAFT' || status === 'UNLISTED'
                    ? shopifyStatusLabels[status]
                    : t('products:shopifyStatus.unknown');
                if (!id) return null;
                return (
                  <ResourceTableRow
                    key={product.id}
                    clickDelegate={`product-${id}`}
                    selected={selectedIds.includes(product.id)}
                  >
                    <ResourceTableCell>
                      <AdminResourceName text={product.title}>
                        {({ textRef, interestFor, tooltip }) => (
                          <>
                            <div class="product-resource-identity">
                              <s-checkbox
                                accessibilityLabel={t('products:actions.selectProduct', { productName: product.title })}
                                checked={selectedIds.includes(product.id)}
                                onChange={(event) => {
                                  event.stopPropagation();
                                  changeSelection(
                                    event.currentTarget.checked
                                      ? [...selectedIds, product.id]
                                      : selectedIds.filter((selectedId) => selectedId !== product.id),
                                  );
                                }}
                              />
                              <div class="product-resource-thumbnail">
                                {product.imageUrl ? (
                                  <s-thumbnail src={product.imageUrl} size="small" alt="" />
                                ) : (
                                  <s-box
                                    inlineSize="40px"
                                    blockSize="40px"
                                    background="subdued"
                                    border="base"
                                    borderRadius="base"
                                  >
                                    <s-stack alignItems="center" justifyContent="center" blockSize="100%">
                                      <s-icon type="product" color="subdued" />
                                    </s-stack>
                                  </s-box>
                                )}
                              </div>
                              <s-link
                                id={`product-${id}`}
                                href={productConfigHref(id)}
                                tone="auto"
                                interestFor={interestFor}
                              >
                                <div class="catalog-product-name" ref={textRef}>
                                  <s-text fontWeight="medium">{product.title}</s-text>
                                </div>
                              </s-link>
                            </div>
                            {tooltip}
                          </>
                        )}
                      </AdminResourceName>
                    </ResourceTableCell>
                    <ResourceTableCell>
                      <s-stack gap="small-200" alignItems="start">
                        {configuration === 'unavailable' ? (
                          <s-text color="subdued">{configurationLabels.unavailable}</s-text>
                        ) : (
                          <s-badge tone={configuration === 'published' && !notForSale ? 'success' : 'neutral'}>
                            {configurationLabels[configuration]}
                          </s-badge>
                        )}
                        {notForSale && <s-badge tone="warning">{t('products:freeProduct.notForSale')}</s-badge>}
                        {!!freeProductId && productNumber(product.id) === freeProductId && (
                          <s-badge tone="info">{t('products:freeProduct.badge')}</s-badge>
                        )}
                        {status === 'DRAFT' || status === 'ARCHIVED' ? (
                          // Shoppers cannot see a Draft or Archived product, published setup or not (T3b-3).
                          <>
                            <s-text interestFor={`product-hidden-${id}`}>
                              <s-badge tone="warning">{shopifyStatus}</s-badge>
                              <s-text accessibilityVisibility="exclusive">{` ${t('products:shopifyStatus.hidden')}`}</s-text>
                            </s-text>
                            <s-tooltip id={`product-hidden-${id}`}>{t('products:shopifyStatus.hidden')}</s-tooltip>
                          </>
                        ) : (
                          <s-text color="subdued">{shopifyStatus}</s-text>
                        )}
                      </s-stack>
                    </ResourceTableCell>
                    <ResourceTableCell>
                      <AdminValueSummary
                        id={`product-methods-${id}`}
                        label={t('products:summary.methods')}
                        viewAllLabel={t('products:summary.viewAllMethods')}
                        resourceName={product.title}
                        values={product.configurationSummary?.methods ?? null}
                        emptyLabel={t('products:summary.noneConfigured')}
                      />
                    </ResourceTableCell>
                    <ResourceTableCell>
                      <AdminValueSummary
                        id={`product-locations-${id}`}
                        label={t('products:summary.printLocations')}
                        viewAllLabel={t('products:summary.viewAllPrintLocations')}
                        resourceName={product.title}
                        values={product.configurationSummary?.locations ?? null}
                        emptyLabel={t('products:summary.noneConfigured')}
                      />
                    </ResourceTableCell>
                    <ResourceTableCell format="numeric">
                      <s-number>
                        {numberFormat.format(variantCount.count)}
                        {variantCount.atLeast ? '+' : ''}
                      </s-number>
                    </ResourceTableCell>
                  </ResourceTableRow>
                );
              })}
            </ResourceTableBody>
          </AdminResourceTable>
        )}
        {page && page.products.length > 0 && hasUnknownPreviousPages && (
          <s-box padding="base">
            <s-button variant="tertiary" disabled={loading} onClick={() => void load(appliedSearch, [null])}>
              {t('products:actions.firstPage')}
            </s-button>
          </s-box>
        )}
        {state.kind === 'ready' && page && page.products.length === 0 && page.nextCursor && (
          <s-empty-state heading={t('products:empty.noneOnPage')}>
            <s-paragraph slot="subheading">{t('products:empty.laterPagesMayMatch')}</s-paragraph>
            <s-button
              slot="primary-action"
              variant="primary"
              disabled={loading}
              onClick={(): void => {
                if (page.nextCursor) void load(appliedSearch, [...cursors, page.nextCursor]);
              }}
            >
              {t('products:actions.keepSearching')}
            </s-button>
          </s-empty-state>
        )}
        {state.kind === 'ready' && page && page.products.length === 0 && !page.nextCursor && (
          <s-empty-state
            heading={
              hasCursor
                ? t('products:empty.noneOnPage')
                : queryActive
                  ? t('products:empty.noProductsFound')
                  : t('products:empty.noProductsYet')
            }
          >
            {(hasCursor || appliedSearch) && (
              <s-paragraph slot="subheading">
                {hasCursor
                  ? t('products:empty.returnFirstOrSearch')
                  : searchEmpty
                    ? t('products:empty.searchListsConfigured', { action: t('home:products.configure') })
                    : t('products:empty.changeProductSearch')}
              </s-paragraph>
            )}
            {hasCursor ? (
              <s-button
                slot="primary-action"
                variant="primary"
                disabled={loading}
                onClick={() => void load(appliedSearch, [null])}
              >
                {t('products:actions.firstPage')}
              </s-button>
            ) : searchEmpty ? (
              <>
                {configureButton}
                <s-button slot="secondary-actions" disabled={loading} onClick={showAllProducts}>
                  {t('products:actions.showAll')}
                </s-button>
              </>
            ) : queryActive ? (
              <s-button slot="primary-action" variant="primary" disabled={loading} onClick={showAllProducts}>
                {t('products:actions.showAll')}
              </s-button>
            ) : canConfigure ? (
              configureButton
            ) : (
              picker === 'unavailable' && (
                <s-button
                  slot="primary-action"
                  variant="primary"
                  loading={creation === 'creating'}
                  disabled={creation === 'creating'}
                  onClick={() => void addProduct()}
                >
                  {t('home:products.add')}
                </s-button>
              )
            )}
          </s-empty-state>
        )}
      </s-box>
    </s-page>
  );
}

export default withAdminLocale(ProductsOverview);
