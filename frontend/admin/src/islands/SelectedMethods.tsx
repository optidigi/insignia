import { LANGUAGE_OPTIONS } from '@insignia/ui-localization/core';
import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import AdminIndexToolbar from '../components/AdminIndexToolbar.tsx';
import AdminSaveBar from '../components/AdminSaveBar.tsx';
import { DecimalField } from '../components/DecimalField.tsx';
import {
  type MethodConfiguration,
  type MethodProduct,
  methodErrors,
  newMethod,
  productReadiness,
  productsUsing,
} from '../methods/method-configuration.mts';
import Dialog from '../methods/method-dialog.tsx';
import MethodIndex from '../methods/method-index.tsx';
import { downloadMethodSummary, duplicateConfiguration, methodPreviewLimit } from '../methods/method-management.mts';
import MethodSummary from '../methods/method-summary.tsx';
import { canonicalPriceText } from '../methods/method-workflow-prices.mts';
import {
  confirmMethodNavigation,
  createMethodWorkflowState,
  type MethodWorkflowEvent,
  type MethodWorkflowNavigationTarget,
  methodWorkflowDirty,
  methodWorkflowReducer,
  requestMethodNavigation,
} from '../methods/method-workflow-state.mts';
import { priceProblemText } from '../methods/price-problem.ts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { isShopifyBusy, isUnansweredRequest } from '../shared/admin-request.ts';
import { localizedDecimalText } from '../shared/decimal-input.mts';
import { withEmbeddedContext } from '../shared/embedded-context.ts';
import { hostToast } from '../shared/host-toast.ts';
import { leavePage } from '../shared/leave-page.ts';
import { scrollInPage, showAfterDialog } from '../shared/scroll-in-page.ts';

const indexPath = '/admin/methods';
const saveBarId = 'method-draft-save-bar';
/** Live products that a new price of the method changes on Save, and those with only prices of their own. */
export type LivePrices = { changed: number; own: number };
type MethodNotice =
  | { kind: 'method-unavailable' }
  | { kind: 'storage-failure' }
  /** The save may be stored. */
  | { kind: 'unanswered' }
  | { kind: 'busy' }
  | { kind: 'saved'; created: boolean }
  | { kind: 'duplicated' }
  | { kind: 'deleted'; count: number };

/** Problems stay on the page until they are read or solved. */
const isProblem = (notice: MethodNotice) => ['storage-failure', 'unanswered', 'busy'].includes(notice.kind);
const isDone = (notice: MethodNotice) => ['saved', 'duplicated', 'deleted'].includes(notice.kind);

function formatMethodNotice(notice: MethodNotice, t: ReturnType<typeof useAdminLocale>['t'], locale: string): string {
  if (notice.kind === 'method-unavailable') return t('methods:workflow.notices.methodUnavailable');
  if (notice.kind === 'storage-failure') return t('methods:workflow.notices.storageFailure');
  if (notice.kind === 'unanswered') return t('methods:workflow.notices.unanswered');
  if (notice.kind === 'busy') return t('admin-shell:errors.shopifyBusy');
  if (notice.kind === 'saved')
    return t(notice.created ? 'methods:workflow.notices.created' : 'methods:workflow.notices.saved');
  if (notice.kind === 'duplicated') return t('methods:workflow.notices.duplicated');
  return t('methods:workflow.notices.deleted', {
    count: notice.count,
    formattedCount: new Intl.NumberFormat(locale).format(notice.count),
  });
}

/** Selected presentation/reducer shared by demo and production; persistence is a port. */
export default function SelectedMethods({
  initial,
  products,
  persist,
  livePrices,
  hasUnfinished,
  translationsEnabled = false,
  currency,
  methodCurrencies = {},
  production = false,
  readOnly = false,
}: {
  production?: boolean;
  readOnly?: boolean;
  initial: MethodConfiguration[];
  products: MethodProduct[];
  /** Resolves with the methods as stored. */
  persist(next: MethodConfiguration[]): Promise<MethodConfiguration[]>;
  /** An earlier save may be stored although it failed here; the next one, or Discard, settles it. */
  hasUnfinished?(): boolean;
  livePrices?(methodId: string): Promise<LivePrices>;
  translationsEnabled?: boolean;
  currency: string;
  methodCurrencies?: Record<string, string>;
}) {
  const [pending, setPending] = useState(false);
  const [unfinished, setUnfinished] = useState(false);
  const [translationLocale, setTranslationLocale] = useState('');
  const [priceReviewSessions, setPriceReviewSessions] = useState<string[]>([]);
  const writing = useRef(false);
  const newIdentities = useRef(new Map<string, string>());
  function operationIdentity(key: string) {
    const existing = newIdentities.current.get(key);
    if (existing) return existing;
    const id = crypto.randomUUID();
    newIdentities.current.set(key, id);
    return id;
  }
  const { t, formatLocale } = useAdminLocale();
  const emptyMethod = newMethod;
  const initialId = location.pathname.startsWith(`${indexPath}/`) ? location.pathname.slice(indexPath.length + 1) : '';
  const initialWorkflow = useMemo(
    () =>
      createMethodWorkflowState(
        initial,
        initialId === 'new' ? emptyMethod() : (initial.find((method) => method.id === initialId) ?? null),
        crypto.randomUUID(),
        emptyMethod(),
      ),
    [],
  );
  const [workflow, dispatchWorkflow] = useReducer(methodWorkflowReducer, initialWorkflow);
  const workflowRef = useRef(workflow);
  workflowRef.current = workflow;
  function sendWorkflow(event: MethodWorkflowEvent) {
    if (writing.current || (readOnly && event.type !== 'route-opened')) return workflowRef.current;
    const next = methodWorkflowReducer(workflowRef.current, event);
    workflowRef.current = next;
    dispatchWorkflow(event);
    return next;
  }
  const methods = workflow.methods;
  const editor = workflow.editor;
  const errors = workflow.errors;
  const removing = workflow.dialog.kind === 'remove' ? workflow.dialog.targets : null;
  const duplicateDialog = workflow.dialog.kind === 'duplicate' ? workflow.dialog : null;
  const duplicating = duplicateDialog;
  const duplicateError = duplicateDialog?.error;
  const [productQuery, setProductQuery] = useState('');
  const [productPage, setProductPage] = useState(0);
  const [productSetup, setProductSetup] = useState('all');
  const productList = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<MethodNotice | null>(null);
  const noticeBox = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const current = methods.find((method) => method.id === editor?.id);
  const storedCurrency = editor ? methodCurrencies[editor.id] : undefined;
  const currencyMismatch = editor?.pricing === 'fixed' && storedCurrency !== undefined && storedCurrency !== currency;
  const priceCurrencyReviewed = priceReviewSessions.includes(workflow.editorSessionId);
  const dirty =
    methodWorkflowDirty(workflow) || (currencyMismatch && priceCurrencyReviewed) || (unfinished && !!editor);
  const newPrice =
    !!current &&
    editor?.pricing === 'fixed' &&
    !methodErrors(editor, currency).amount &&
    (current.pricing !== 'fixed' ||
      canonicalPriceText(editor.amount, currency) !== canonicalPriceText(current.amount, currency));
  const [affected, setAffected] = useState<LivePrices | null>(null);
  useEffect(() => {
    setAffected(null);
    if (!newPrice || !current || !livePrices) return;
    let shown = true;
    // Without an answer there is no line; saving works the same.
    livePrices(current.id).then(
      (value) => shown && setAffected(value),
      () => {},
    );
    return () => {
      shown = false;
    };
  }, [newPrice, current?.id]);
  const formatCount = (count: number) => ({
    count,
    formattedCount: new Intl.NumberFormat(formatLocale).format(count),
  });
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const claimedDialogCommits = useRef(new Set<string>());
  const historyPosition = useRef(0);
  const restoringHistory = useRef(false);
  const allowedTraversal = useRef(false);
  // Every product can add any library method; the list shows the products whose setup uses it.
  const matched = editor ? productsUsing(editor, products) : [];
  const filteredProducts = matched.filter(
    (product) =>
      product.title.toLocaleLowerCase(formatLocale).includes(productQuery.trim().toLocaleLowerCase(formatLocale)) &&
      (productSetup === 'all' || (editor && productReadiness(editor, product).ready === (productSetup === 'ready'))),
  );
  const pageCount = Math.max(1, Math.ceil(filteredProducts.length / 8));
  const safePage = Math.min(productPage, pageCount - 1);
  const visibleProducts = filteredProducts.slice(safePage * 8, (safePage + 1) * 8);
  const needingSetup = editor ? matched.filter((product) => !productReadiness(editor, product).ready).length : 0;

  function focusPage() {
    requestAnimationFrame(() => {
      main.current?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    });
  }
  function showPath(path: string, push = true) {
    setTranslationLocale('');
    if (push) {
      historyPosition.current++;
      history.pushState({ methodPosition: historyPosition.current }, '', withEmbeddedContext(path, location.href));
    }
    const id = path.startsWith(`${indexPath}/`) ? path.slice(indexPath.length + 1) : '';
    const nextEditor =
      id === 'new' ? emptyMethod() : (workflowRef.current.methods.find((method) => method.id === id) ?? null);
    sendWorkflow({ type: 'route-opened', sessionId: crypto.randomUUID(), editor: nextEditor });
    setProductQuery('');
    setProductPage(0);
    setProductSetup('all');
    focusPage();
  }
  function requestNavigation(target: MethodWorkflowNavigationTarget) {
    const transition = requestMethodNavigation(workflowRef.current, target, crypto.randomUUID(), dirtyRef.current);
    if (transition.decision.kind === 'confirm') {
      sendWorkflow({
        type: 'navigation-requested',
        confirmationId: transition.decision.id,
        target,
        additionalDirty: dirtyRef.current,
      });
    }
    if (transition.decision.kind === 'navigate') performNavigation(transition.decision.target);
  }
  function performNavigation(target: MethodWorkflowNavigationTarget) {
    if (target.kind === 'method-route') {
      showPath(target.path);
    } else if (target.kind === 'external') {
      void leavePage({
        href: target.href,
        saveBarId,
        disarm: () => {
          dirtyRef.current = false;
        },
      });
    } else {
      allowedTraversal.current = true;
      history.go(target.delta);
    }
  }
  function navigate(path: string) {
    requestNavigation({ kind: 'method-route', path });
  }
  useEffect(() => {
    document.documentElement.dataset.adminContentReady = 'true';
    document.dispatchEvent(new Event('insignia:admin-ready'));
    const missing =
      initialId && initialId !== 'new' && !workflowRef.current.methods.some((method) => method.id === initialId);
    if (missing) setNotice({ kind: 'method-unavailable' });
    history.replaceState(
      { methodPosition: 0 },
      '',
      missing || location.pathname === '/admin/settings/methods'
        ? withEmbeddedContext(indexPath, location.href)
        : location.href,
    );
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current) event.preventDefault();
    };
    const pop = (event: PopStateEvent) => {
      if (restoringHistory.current) {
        restoringHistory.current = false;
        return;
      }
      const state: unknown = event.state;
      const position =
        state && typeof state === 'object' && 'methodPosition' in state && typeof state.methodPosition === 'number'
          ? state.methodPosition
          : 0;
      const delta = position - historyPosition.current;
      if (dirtyRef.current && !allowedTraversal.current && delta) {
        requestNavigation({ kind: 'history', delta });
        restoringHistory.current = true;
        history.go(-delta);
        return;
      }
      allowedTraversal.current = false;
      historyPosition.current = position;
      showPath(location.pathname, false);
    };
    // Native host and in-app navigation must use the same unsaved-change guard.
    const links = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event
        .composedPath()
        .find(
          (node): node is Element =>
            node instanceof Element && node.matches('s-link[href],s-button[href],s-clickable[href]'),
        );
      if (!link || link.getAttribute('target') === '_blank') return;
      const target = new URL(link.getAttribute('href') ?? '', location.href);
      if (target.origin !== location.origin) return;
      if (target.pathname === location.pathname && target.search === location.search && target.hash) return;
      if (target.pathname.startsWith(indexPath)) {
        event.preventDefault();
        navigate(target.pathname);
      } else if (dirtyRef.current) {
        event.preventDefault();
        requestNavigation({ kind: 'external', href: target.href });
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('popstate', pop);
    document.addEventListener('click', links, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('popstate', pop);
      document.removeEventListener('click', links, true);
    };
  }, []);
  /** `busy`: Shopify was throttling and nothing happened; the same save can simply be tried again. */
  async function persistMethods(
    next: MethodConfiguration[],
  ): Promise<MethodConfiguration[] | 'busy' | 'unanswered' | 'failed'> {
    if (writing.current || readOnly) return 'failed';
    writing.current = true;
    setPending(true);
    try {
      return await persist(next);
    } catch (error) {
      const reason = isShopifyBusy(error) ? 'busy' : isUnansweredRequest(error) ? 'unanswered' : 'failed';
      setNotice({ kind: reason === 'failed' ? 'storage-failure' : reason });
      return reason;
    } finally {
      writing.current = false;
      setPending(false);
      setUnfinished(!!hasUnfinished?.());
    }
  }
  useEffect(() => {
    if (!notice) return;
    if (isProblem(notice)) {
      scrollInPage(noticeBox.current, 'center');
      return;
    }
    if (isDone(notice))
      try {
        hostToast()?.show(formatMethodNotice(notice, t, formatLocale), { duration: 5000 });
      } catch {
        // The method itself is stored.
      }
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function save() {
    if (writing.current || readOnly) return;
    const currentState = workflowRef.current;
    const currentEditor = currentState.editor;
    if (!currentEditor) return;
    const invalid = methodErrors(currentEditor, currency);
    if (
      currentEditor.pricing === 'fixed' &&
      methodCurrencies[currentEditor.id] &&
      methodCurrencies[currentEditor.id] !== currency &&
      !priceReviewSessions.includes(currentState.editorSessionId)
    )
      invalid.amount = 'invalid-price';
    sendWorkflow({ type: 'validation-failed', sessionId: currentState.editorSessionId, errors: invalid });
    if (Object.keys(invalid).length) {
      if (invalid.name && !currentEditor.name.trim()) setTranslationLocale('');
      requestAnimationFrame(() => {
        const field = main.current?.querySelector<HTMLElement>('[data-invalid="true"]');
        scrollInPage(field, 'center');
        field?.focus({ preventScroll: true });
      });
      return;
    }
    if (!currentEditor.id && currentState.methods.length >= methodPreviewLimit) return;
    const value = {
      ...currentEditor,
      id: currentEditor.id || operationIdentity(currentState.editorSessionId),
      name: currentEditor.name.trim(),
      explanation: currentEditor.explanation.trim(),
      amount: currentEditor.pricing === 'product' ? '' : canonicalPriceText(currentEditor.amount, currency),
      translations:
        currentEditor.translations &&
        Object.fromEntries(
          Object.entries(currentEditor.translations).flatMap(([locale, fields]) => {
            const name = fields.name?.trim();
            const explanation = fields.explanation?.trim();
            return name || explanation
              ? [[locale, { ...(name ? { name } : {}), ...(explanation ? { explanation } : {}) }]]
              : [];
          }),
        ),
    };
    const next = currentEditor.id
      ? currentState.methods.map((item) => (item.id === currentEditor.id ? value : item))
      : [...currentState.methods, value];
    const stored = await persistMethods(next);
    if (typeof stored === 'string') return;
    if (!stored.some((method) => method.id === value.id)) {
      // Its deletion, confirmed earlier, has now been finished.
      sendWorkflow({ type: 'methods-stored', methods: stored });
      setNotice({ kind: 'storage-failure' });
      return;
    }
    sendWorkflow({ type: 'method-saved', sessionId: currentState.editorSessionId, method: value });
    sendWorkflow({ type: 'methods-stored', methods: stored });
    // A created method gets its own URL; the query (host context, locale) stays so a reload reopens it.
    history.replaceState(
      { methodPosition: historyPosition.current },
      '',
      `${indexPath}/${value.id}${location.search}${location.hash}`,
    );
    setNotice({ kind: 'saved', created: !currentEditor.id });
  }
  async function discardEditor() {
    if (readOnly || writing.current) return;
    const { editorSessionId: sessionId, editor, methods } = workflowRef.current;
    if (hasUnfinished?.()) {
      // The earlier save may have arrived: finish it and put back what was there before. That deletes a method it
      // created, so what is on the page gets another identity.
      newIdentities.current.delete(sessionId);
      const stored = await persistMethods(methods);
      if (typeof stored === 'string') return;
      sendWorkflow({ type: 'methods-stored', methods: stored });
      setNotice(null);
    }
    if (editor?.id && !workflowRef.current.methods.some((method) => method.id === editor.id)) {
      dirtyRef.current = false;
      showPath(indexPath);
      return;
    }
    setPriceReviewSessions((sessions) => sessions.filter((value) => value !== sessionId));
    sendWorkflow({ type: 'draft-discarded', sessionId });
  }
  function cancelLeave() {
    const dialog = workflowRef.current.dialog;
    if (dialog.kind === 'leave') sendWorkflow({ type: 'navigation-canceled', id: dialog.id });
  }
  function discardAndLeave() {
    const dialog = workflowRef.current.dialog;
    if (dialog.kind !== 'leave') return;
    const transition = confirmMethodNavigation(workflowRef.current, dialog.id);
    sendWorkflow({ type: 'navigation-confirmed', id: dialog.id });
    if (transition.target) performNavigation(transition.target);
  }
  function startDuplicate(source: MethodConfiguration) {
    if (readOnly || writing.current) return;
    sendWorkflow({
      type: 'duplicate-opened',
      id: crypto.randomUUID(),
      source,
      suggestedName: duplicateConfiguration(source, workflowRef.current.methods, '').name,
    });
  }
  async function createDuplicate() {
    const currentState = workflowRef.current;
    const dialog = currentState.dialog;
    if (dialog.kind !== 'duplicate' || currentState.methods.length >= methodPreviewLimit) return;
    if (claimedDialogCommits.current.has(dialog.id)) return;
    const copy = {
      ...duplicateConfiguration(dialog.source, currentState.methods, operationIdentity(dialog.id)),
      name: dialog.name.trim(),
    };
    const invalid = methodErrors(copy, currency);
    if (invalid.name) {
      sendWorkflow({ type: 'duplicate-failed', id: dialog.id, reason: 'invalid-name' });
      return;
    }
    const next = [...currentState.methods, copy];
    claimedDialogCommits.current.add(dialog.id);
    const outcome = await persistMethods(next);
    if (typeof outcome === 'string') {
      claimedDialogCommits.current.delete(dialog.id);
      sendWorkflow({
        type: 'duplicate-failed',
        id: dialog.id,
        reason: outcome === 'failed' ? 'storage-failure' : outcome,
      });
      return;
    }
    sendWorkflow({ type: 'method-duplicated', id: dialog.id, method: copy });
    sendWorkflow({ type: 'methods-stored', methods: outcome });
    showPath(`${indexPath}/${copy.id}`);
    setNotice({ kind: 'duplicated' });
  }
  function requestRemoval(targets: MethodConfiguration[]) {
    if (readOnly || writing.current) return;
    sendWorkflow({ type: 'removal-opened', id: crypto.randomUUID(), targets });
  }
  async function confirmRemoval() {
    const currentState = workflowRef.current;
    const dialog = currentState.dialog;
    if (dialog.kind !== 'remove' || claimedDialogCommits.current.has(dialog.id)) return;
    const removedIds = dialog.targets.map((method) => method.id);
    const ids = new Set(removedIds);
    const next = currentState.methods.filter((method) => !ids.has(method.id));
    claimedDialogCommits.current.add(dialog.id);
    const stored = await persistMethods(next);
    if (typeof stored === 'string') {
      claimedDialogCommits.current.delete(dialog.id);
      // The notice stands on the page, behind the dialog.
      sendWorkflow({ type: 'removal-canceled', id: dialog.id });
      showAfterDialog(() => noticeBox.current);
      return;
    }
    sendWorkflow({ type: 'methods-deleted', id: dialog.id, methodIds: removedIds });
    sendWorkflow({ type: 'methods-stored', methods: stored });
    if (currentState.editor && ids.has(currentState.editor.id)) {
      dirtyRef.current = false;
      showPath(indexPath);
    }
    setNotice({ kind: 'deleted', count: dialog.targets.length });
    focusPage();
  }
  const duplicate =
    editor &&
    methods.some(
      (method) => method.id !== editor.id && method.name.toLocaleLowerCase() === editor.name.trim().toLocaleLowerCase(),
    );
  return (
    <div class="method-workflow" ref={main} tabIndex={-1} aria-busy={pending}>
      {/* Dialogs stay outside this inert region: a modal must not have an inert ancestor. */}
      <div class="method-workflow-content" inert={pending || (readOnly && !!editor) || undefined}>
        {production && editor && (
          <AdminSaveBar
            id={saveBarId}
            dirty={dirty}
            saving={pending}
            canSave={dirty && !pending && !readOnly}
            canDiscard={dirty && !pending && !readOnly}
            onSave={() => void save()}
            onDiscard={() => void discardEditor()}
            discardDescription={t('methods:workflow.copy.leaveDescription')}
            showFallback={false}
            manageNavigation={false}
          />
        )}
        <s-page
          heading={editor ? current?.name || t('methods:workflow.createTitle') : t('methods:workflow.title')}
          inlineSize="large"
        >
          {!editor && methods.length > 0 && (
            <s-button
              slot="secondary-actions"
              variant="secondary"
              onClick={() => downloadMethodSummary(methods, products, currency, methodCurrencies)}
            >
              {t('methods:workflow.actions.exportAll')}
            </s-button>
          )}
          {editor ? (
            <s-link slot="breadcrumb-actions" href={indexPath}>
              {t('methods:workflow.actions.methodsBreadcrumb')}
            </s-link>
          ) : (
            methods.length > 0 && (
              <s-button
                slot="primary-action"
                variant="primary"
                disabled={readOnly || pending || methods.length >= methodPreviewLimit}
                onClick={() => navigate(`${indexPath}/new`)}
              >
                {t('methods:workflow.actions.create')}
              </s-button>
            )
          )}
          {editor && current && (
            <s-button
              slot="secondary-actions"
              variant="secondary"
              icon="duplicate"
              disabled={readOnly || pending || dirty || methods.length >= methodPreviewLimit}
              onClick={() => startDuplicate(current)}
            >
              {t('methods:workflow.actions.duplicate')}
            </s-button>
          )}
          {editor && current && (
            <>
              <s-button slot="secondary-actions" variant="secondary" commandFor="method-detail-actions">
                {t('methods:workflow.actions.more')}
              </s-button>
              <s-menu id="method-detail-actions" accessibilityLabel={t('methods:workflow.actions.methodActions')}>
                <s-button
                  disabled={dirty}
                  onClick={() => downloadMethodSummary([current], products, currency, methodCurrencies)}
                >
                  {t('methods:workflow.actions.exportSummary')}
                </s-button>
                <s-button tone="critical" disabled={readOnly || pending} onClick={() => requestRemoval([current])}>
                  {t('methods:workflow.actions.delete')}
                </s-button>
              </s-menu>
            </>
          )}
          {/* Shopify's own message says that something is done; without it, the page does. */}
          {notice && !(isDone(notice) && hostToast()) && (
            <div ref={noticeBox} tabIndex={-1} class={`method-notice${editor ? ' is-detail' : ''}`}>
              <s-box paddingBlockEnd="base">
                <div role="status">
                  <s-banner
                    tone={isProblem(notice) ? 'critical' : isDone(notice) ? 'success' : 'info'}
                    dismissible
                    onDismiss={() => setNotice(null)}
                  >
                    {formatMethodNotice(notice, t, formatLocale)}
                  </s-banner>
                </div>
              </s-box>
            </div>
          )}
          {editor ? (
            <>
              {!current && methods.length >= methodPreviewLimit && (
                <s-banner tone="info">
                  {t('methods:workflow.copy.setupLimitReached', {
                    formattedCount: new Intl.NumberFormat(formatLocale).format(methodPreviewLimit),
                  })}
                </s-banner>
              )}
              {dirty && (
                <section hidden data-preview-save-bar aria-label={t('methods:workflow.copy.unsavedChanges')}>
                  <s-button onClick={() => void discardEditor()}>{t('admin-shell:shared.actions.discard')}</s-button>
                  <s-button
                    variant="primary"
                    disabled={!editor.id && methods.length >= methodPreviewLimit}
                    onClick={save}
                  >
                    {t('common:actions.save')}
                  </s-button>
                </section>
              )}
              <div class="method-detail-layout">
                <div class="method-main-column">
                  <s-section heading={t('methods:workflow.fields.details')}>
                    <s-stack gap="base">
                      {translationsEnabled && (
                        <s-select
                          label={t('methods:workflow.fields.translationLanguage')}
                          value={translationLocale || 'default'}
                          onChange={(event) =>
                            setTranslationLocale(
                              event.currentTarget.value === 'default' ? '' : event.currentTarget.value,
                            )
                          }
                        >
                          <s-option value="default">{t('methods:workflow.fields.defaultText')}</s-option>
                          {LANGUAGE_OPTIONS.map((language) => (
                            <s-option key={language.value} value={language.value}>
                              {language.label}
                            </s-option>
                          ))}
                        </s-select>
                      )}
                      <s-text-field
                        data-invalid={!!errors.name}
                        label={t('methods:workflow.fields.name')}
                        name="method-name"
                        value={translationLocale ? (editor.translations?.[translationLocale]?.name ?? '') : editor.name}
                        placeholder={translationLocale ? editor.name : undefined}
                        maxLength={80}
                        required={!translationLocale}
                        error={errors.name ? t('methods:workflow.copy.nameRequired') : ''}
                        details={t('methods:workflow.fields.nameHelp')}
                        onInput={(event) =>
                          sendWorkflow(
                            translationLocale
                              ? {
                                  type: 'method-translation-edited',
                                  sessionId: workflow.editorSessionId,
                                  locale: translationLocale,
                                  field: 'name',
                                  value: event.currentTarget.value,
                                }
                              : {
                                  type: 'method-name-edited',
                                  sessionId: workflow.editorSessionId,
                                  value: event.currentTarget.value,
                                },
                          )
                        }
                      />
                      <s-text-area
                        label={t(
                          production
                            ? 'methods:workflow.fields.realExplanation'
                            : 'methods:workflow.fields.explanation',
                        )}
                        details={t(
                          production
                            ? 'methods:workflow.fields.realExplanationHelp'
                            : 'methods:workflow.fields.explanationHelp',
                        )}
                        name="method-description"
                        value={
                          translationLocale
                            ? (editor.translations?.[translationLocale]?.explanation ?? '')
                            : editor.explanation
                        }
                        placeholder={translationLocale ? editor.explanation : undefined}
                        maxLength={240}
                        rows={2}
                        onInput={(event) =>
                          sendWorkflow(
                            translationLocale
                              ? {
                                  type: 'method-translation-edited',
                                  sessionId: workflow.editorSessionId,
                                  locale: translationLocale,
                                  field: 'explanation',
                                  value: event.currentTarget.value,
                                }
                              : {
                                  type: 'method-explanation-edited',
                                  sessionId: workflow.editorSessionId,
                                  value: event.currentTarget.value,
                                },
                          )
                        }
                      />
                      {translationsEnabled && translationLocale && (
                        <s-paragraph color="subdued">{t('methods:workflow.copy.translationFallback')}</s-paragraph>
                      )}
                      {duplicate && <s-banner tone="warning">{t('methods:workflow.copy.duplicateWarning')}</s-banner>}
                    </s-stack>
                  </s-section>
                  <s-section heading={t('methods:workflow.fields.defaultPricing')}>
                    <s-stack gap="base">
                      <s-paragraph color="subdued">
                        {t(
                          production
                            ? 'methods:workflow.copy.realDefaultsDescription'
                            : 'methods:workflow.copy.defaultsDescription',
                        )}
                      </s-paragraph>
                      <s-choice-list
                        label={t('methods:workflow.fields.pricing')}
                        labelAccessibilityVisibility="exclusive"
                        name="method-pricing"
                        values={[editor.pricing]}
                        onChange={(event) =>
                          sendWorkflow({
                            type: 'pricing-kind-changed',
                            sessionId: workflow.editorSessionId,
                            value: event.currentTarget.values[0] === 'product' ? 'product' : 'fixed',
                          })
                        }
                      >
                        <s-choice value="fixed">
                          {t('methods:workflow.pricing.fixed')}
                          <s-text slot="details">
                            {t(
                              production
                                ? 'methods:workflow.copy.realFixedPriceDescription'
                                : 'methods:workflow.copy.fixedPriceDescription',
                            )}
                          </s-text>
                        </s-choice>
                        <s-choice value="product">
                          {t('methods:workflow.pricing.productSpecific')}
                          <s-text slot="details">{t('methods:workflow.copy.productPricingDescription')}</s-text>
                        </s-choice>
                      </s-choice-list>
                      {currencyMismatch && !priceCurrencyReviewed && (
                        <s-banner tone="warning">
                          {t('methods:workflow.copy.currencyReview', {
                            amount: `${storedCurrency} ${localizedDecimalText(editor.amount, formatLocale, storedCurrency)}`,
                            currency,
                          })}
                        </s-banner>
                      )}
                      {editor.pricing === 'fixed' ? (
                        <div class="method-price-field">
                          <DecimalField
                            currency={currency}
                            data-invalid={!!errors.amount}
                            label={t('methods:workflow.fields.pricePerLocation')}
                            name="method-amount"
                            value={currencyMismatch && !priceCurrencyReviewed ? '' : editor.amount}
                            error={
                              errors.amount
                                ? priceProblemText(
                                    currencyMismatch && !priceCurrencyReviewed ? '' : editor.amount,
                                    currency,
                                    { t, formatLocale },
                                  )
                                : ''
                            }
                            details={t('methods:workflow.fields.priceHelp')}
                            onValue={(value) => {
                              if (readOnly || writing.current) return;
                              setPriceReviewSessions((sessions) =>
                                sessions.includes(workflow.editorSessionId)
                                  ? sessions
                                  : [...sessions, workflow.editorSessionId],
                              );
                              sendWorkflow({
                                type: 'default-price-edited',
                                sessionId: workflow.editorSessionId,
                                value,
                              });
                            }}
                          />
                          {newPrice && affected && affected.changed > 0 && (
                            <s-box paddingBlockStart="small-200">
                              <s-paragraph>
                                <s-text type="strong">
                                  {t('methods:workflow.fields.livePrices', formatCount(affected.changed))}
                                </s-text>
                              </s-paragraph>
                              {affected.own > 0 && (
                                <s-paragraph color="subdued">
                                  {t('methods:workflow.fields.ownPrices', formatCount(affected.own))}
                                </s-paragraph>
                              )}
                            </s-box>
                          )}
                        </div>
                      ) : (
                        <s-paragraph color="subdued">
                          {t('methods:workflow.copy.productSpecificDescription')}
                        </s-paragraph>
                      )}
                    </s-stack>
                  </s-section>
                  <s-section heading={t('methods:workflow.fields.productAvailability')}>
                    <s-stack gap="base">
                      <s-paragraph color="subdued">{t('methods:workflow.copy.availableOnAllProducts')}</s-paragraph>
                      <s-divider />
                      <div id="method-products" class="method-product-heading" ref={productList} tabIndex={-1}>
                        <s-heading>
                          {t('methods:index.counts.products', {
                            count: matched.length,
                            formattedCount: new Intl.NumberFormat(formatLocale).format(matched.length),
                          })}
                        </s-heading>
                        {needingSetup > 0 && (
                          <s-badge tone="warning">
                            {t('methods:workflow.copy.needsSetupCount', {
                              count: needingSetup,
                              formattedCount: new Intl.NumberFormat(formatLocale).format(needingSetup),
                            })}
                          </s-badge>
                        )}
                      </div>
                      {!matched.length ? (
                        <s-paragraph color="subdued">{t('methods:workflow.empty.notUsed')}</s-paragraph>
                      ) : (
                        <>
                          {needingSetup > 0 && (
                            <s-paragraph color="subdued">
                              {editor.pricing === 'fixed'
                                ? t('methods:workflow.copy.setupFixedPrice')
                                : t('methods:workflow.copy.setupProductPrice')}
                            </s-paragraph>
                          )}
                          {(matched.length > 8 || needingSetup > 0 || productQuery || productSetup !== 'all') && (
                            <AdminIndexToolbar
                              id="method-assigned-products"
                              label={t('methods:workflow.fields.searchProductsUsing')}
                              value={productQuery}
                              maxLength={100}
                              onInput={(value) => {
                                setProductQuery(value);
                                setProductPage(0);
                              }}
                              resultStatus={t('methods:index.counts.products', {
                                count: filteredProducts.length,
                                formattedCount: new Intl.NumberFormat(formatLocale).format(filteredProducts.length),
                              })}
                              filter={{
                                label: t('methods:workflow.filter.filterProducts'),
                                text:
                                  productSetup === 'all'
                                    ? t('methods:workflow.fields.productSetup')
                                    : productSetup === 'needs'
                                      ? t('methods:workflow.filter.needsSetup')
                                      : t('methods:workflow.filter.configured'),
                                count: productSetup === 'all' ? 0 : 1,
                                content: (
                                  <s-choice-list
                                    label={t('methods:workflow.fields.productSetup')}
                                    name="method-product-setup"
                                    values={[productSetup]}
                                    onChange={(event) => {
                                      setProductSetup(event.currentTarget.values[0] ?? 'all');
                                      setProductPage(0);
                                    }}
                                  >
                                    <s-choice value="all">{t('methods:workflow.filter.allProducts')}</s-choice>
                                    <s-choice value="needs">{t('methods:workflow.filter.needsSetup')}</s-choice>
                                    <s-choice value="ready">{t('methods:workflow.filter.configured')}</s-choice>
                                  </s-choice-list>
                                ),
                              }}
                            />
                          )}

                          <div class="method-products">
                            {visibleProducts.map((product) => {
                              const setup = productReadiness(editor, product);
                              return (
                                <div key={product.id} class="method-product-row">
                                  <s-thumbnail src={product.image} alt="" size="small" />
                                  <div class="method-product-copy">
                                    <s-stack gap="none">
                                      <s-link
                                        tone="neutral"
                                        href={`/admin/products/${product.configurationProductId ?? product.id}/config`}
                                      >
                                        <s-text type="strong">{product.title}</s-text>
                                      </s-link>
                                      {setup.ready ? (
                                        <s-paragraph color="subdued">
                                          {t('methods:workflow.readiness.locations', {
                                            count: setup.locations,
                                            formattedCount: new Intl.NumberFormat(formatLocale).format(setup.locations),
                                          })}
                                        </s-paragraph>
                                      ) : (
                                        <s-link
                                          href={`/admin/products/${product.configurationProductId ?? product.id}/config`}
                                        >
                                          {t(
                                            setup.reason === 'configure-locations'
                                              ? 'methods:workflow.readiness.configureLocations'
                                              : 'methods:workflow.readiness.addProductPrices',
                                          )}
                                        </s-link>
                                      )}
                                    </s-stack>
                                  </div>
                                </div>
                              );
                            })}
                            {!visibleProducts.length && (
                              <s-stack gap="small">
                                <s-paragraph>{t('methods:workflow.filter.noProductMatch')}</s-paragraph>
                                <s-button
                                  variant="tertiary"
                                  onClick={() => {
                                    setProductQuery('');
                                    setProductSetup('all');
                                    setProductPage(0);
                                    requestAnimationFrame(() => productList.current?.focus());
                                  }}
                                >
                                  {t('methods:workflow.filter.clearProductFilters')}
                                </s-button>
                              </s-stack>
                            )}
                          </div>
                          {pageCount > 1 && (
                            <s-stack direction="inline" gap="small" justifyContent="center" alignItems="center">
                              <s-button
                                icon="chevron-left"
                                accessibilityLabel={t('methods:picker.previousProducts')}
                                disabled={!safePage}
                                onClick={() => setProductPage(safePage - 1)}
                              />
                              <s-text>
                                {t('methods:workflow.copy.productPageRange', {
                                  first: new Intl.NumberFormat(formatLocale).format(safePage * 8 + 1),
                                  last: new Intl.NumberFormat(formatLocale).format(
                                    Math.min((safePage + 1) * 8, filteredProducts.length),
                                  ),
                                  formattedCount: new Intl.NumberFormat(formatLocale).format(filteredProducts.length),
                                })}
                              </s-text>
                              <s-button
                                icon="chevron-right"
                                accessibilityLabel={t('methods:picker.nextProducts')}
                                disabled={safePage + 1 >= pageCount}
                                onClick={() => setProductPage(safePage + 1)}
                              />
                            </s-stack>
                          )}
                        </>
                      )}
                    </s-stack>
                  </s-section>
                </div>
                <MethodSummary
                  method={editor}
                  currency={currencyMismatch && !priceCurrencyReviewed ? storedCurrency : currency}
                  count={matched.length}
                  needsSetup={needingSetup}
                  onReview={(needsOnly) => {
                    setProductSetup(needsOnly ? 'needs' : 'all');
                    setProductPage(0);
                    setProductQuery('');
                    requestAnimationFrame(() => {
                      scrollInPage(productList.current, 'start');
                      productList.current?.focus({ preventScroll: true });
                    });
                  }}
                />
              </div>
            </>
          ) : (
            <MethodIndex
              readOnly={readOnly || pending}
              methods={methods}
              currency={currency}
              methodCurrencies={methodCurrencies}
              products={products}
              onCreate={() => navigate(`${indexPath}/new`)}
              onDuplicate={startDuplicate}
              onDelete={requestRemoval}
            />
          )}
        </s-page>
      </div>
      {workflow.dialog.kind === 'leave' && (
        <Dialog
          heading={t('methods:workflow.copy.leaveHeading')}
          cancelLabel={t('admin-shell:shared.saveBar.keepEditing')}
          onClose={cancelLeave}
          actions={
            <s-button slot="primary-action" variant="primary" tone="critical" onClick={discardAndLeave}>
              {t('admin-shell:shared.actions.discard')}
            </s-button>
          }
        >
          <s-paragraph>{t('methods:workflow.copy.leaveDescription')}</s-paragraph>
        </Dialog>
      )}
      {duplicating && (
        <Dialog
          heading={t('methods:workflow.duplicate.title')}
          onClose={() => sendWorkflow({ type: 'duplicate-canceled', id: duplicating.id })}
          actions={
            <s-button slot="primary-action" variant="primary" onClick={createDuplicate}>
              {t('methods:workflow.duplicate.submit')}
            </s-button>
          }
        >
          <s-stack gap="base">
            <s-text-field
              label={t('methods:workflow.duplicate.name')}
              value={duplicating.name}
              maxLength={80}
              required
              error={
                duplicateError === 'invalid-name'
                  ? t('methods:workflow.copy.duplicateNameError')
                  : duplicateError === 'busy'
                    ? t('admin-shell:errors.shopifyBusy')
                    : duplicateError === 'unanswered'
                      ? t('methods:workflow.notices.unanswered')
                      : duplicateError === 'storage-failure'
                        ? t('methods:workflow.copy.duplicateStorageError')
                        : ''
              }
              onInput={(event) =>
                sendWorkflow({
                  type: 'duplicate-name-edited',
                  id: duplicating.id,
                  value: event.currentTarget.value,
                })
              }
            />
            <s-paragraph>{t('methods:workflow.copy.duplicateDescription')}</s-paragraph>
            {methods.some(
              (method) => method.name.toLocaleLowerCase() === duplicating.name.trim().toLocaleLowerCase(),
            ) && <s-banner tone="warning">{t('methods:workflow.copy.duplicateWarningShort')}</s-banner>}
          </s-stack>
        </Dialog>
      )}
      {removing && (
        <Dialog
          heading={
            removing.length === 1
              ? t('methods:workflow.copy.removeOneHeading', { methodName: removing[0]?.name ?? '' })
              : t('methods:workflow.copy.removeManyHeading', {
                  count: removing.length,
                  formattedCount: new Intl.NumberFormat(formatLocale).format(removing.length),
                })
          }
          onClose={() => {
            const dialog = workflowRef.current.dialog;
            if (dialog.kind === 'remove') sendWorkflow({ type: 'removal-canceled', id: dialog.id });
          }}
          actions={
            <s-button slot="primary-action" variant="primary" tone="critical" onClick={confirmRemoval}>
              {removing.length === 1
                ? t('methods:index.actions.deleteMethod')
                : t('methods:index.actions.deleteMethods')}
            </s-button>
          }
        >
          <s-stack gap="base">
            {removing.length > 1 && (
              <s-unordered-list>
                {removing.slice(0, 5).map((method) => (
                  <s-list-item key={method.id}>{method.name}</s-list-item>
                ))}
              </s-unordered-list>
            )}
            {removing.length > 5 && (
              <s-paragraph>
                {t('methods:index.counts.more', {
                  count: removing.length - 5,
                  formattedCount: new Intl.NumberFormat(formatLocale).format(removing.length - 5),
                })}
              </s-paragraph>
            )}
            <s-paragraph>
              {removing.length === 1
                ? t('methods:workflow.copy.removeOneFromAllProducts')
                : t('methods:workflow.copy.removeManyFromAllProducts')}{' '}
              {t(production ? 'methods:workflow.copy.realLeaveSavedData' : 'methods:workflow.copy.leaveSavedData')}
            </s-paragraph>
            {dirty && <s-paragraph>{t('methods:workflow.copy.leaveCurrentChanges')}</s-paragraph>}
          </s-stack>
        </Dialog>
      )}
    </div>
  );
}
