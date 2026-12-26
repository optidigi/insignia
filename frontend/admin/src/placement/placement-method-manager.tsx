import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { DecimalField } from '../components/DecimalField.tsx';
import { availablePlacementMethods, type PlacementMethodCatalog } from '../islands/selected-method-choices.ts';
import Dialog from '../methods/method-dialog.tsx';
import { formatPrice, parsePrice, shownPriceText } from '../methods/method-workflow-prices.mts';
import { priceProblemText } from '../methods/price-problem.ts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import {
  createPlacementMethodManagerState,
  includesPrice,
  type PlacementMethodManagerEvent,
  type PlacementMethodNameError,
  type PriceTarget,
  placementMethodManagerReducer,
} from './placement-method-manager-state.mts';
import type { EditorMethod, EditorPlacement, PlacementProduct } from './placement-workflow-model.mts';

type MethodChanges = Pick<EditorPlacement, 'methodIds' | 'sizes'>;

function priceLabel(
  value: string,
  t: ReturnType<typeof useAdminLocale>['t'],
  locale: string,
  currency: string,
): string {
  const result = parsePrice(value, currency);
  if (result.kind === 'invalid') return t('editor:placementMethodManager.priceUnavailable');
  return result.minor === 0n ? t('editor:placementMethodManager.free') : formatPrice(result.minor, locale, currency);
}

function sizeCoverage(
  methodId: string,
  sizes: MethodChanges['sizes'],
  t: ReturnType<typeof useAdminLocale>['t'],
  locale: string,
  currency: string,
): string {
  const priced = sizes.filter((size) => parsePrice(size.prices[methodId] ?? '', currency).kind === 'valid').length;
  return t('editor:placementMethodManager.sizeCoverage', {
    count: sizes.length,
    priced: new Intl.NumberFormat(locale).format(priced),
    total: new Intl.NumberFormat(locale).format(sizes.length),
  });
}

function priceState(value: string, currency: string): 'not-offered' | 'price-invalid' | 'free' | null {
  if (!value.trim()) return 'not-offered';
  const result = parsePrice(value, currency);
  if (result.kind === 'invalid') return 'price-invalid';
  return result.minor === 0n ? 'free' : null;
}

function nameErrorMessage(reason: PlacementMethodNameError | null, t: ReturnType<typeof useAdminLocale>['t']): string {
  if (reason === 'name-invalid') return t('editor:placementMethodManager.nameInvalid');
  if (reason === 'name-duplicate') return t('editor:placementMethodManager.nameDuplicate');
  if (reason === 'method-add-failed') return t('editor:placementMethodManager.methodAddFailed');
  return '';
}

function priceStateMessage(reason: ReturnType<typeof priceState>, t: ReturnType<typeof useAdminLocale>['t']): string {
  if (reason === 'not-offered') return t('editor:placementMethodManager.priceStates.not-offered');
  if (reason === 'price-invalid') return t('editor:placementMethodManager.priceStates.price-invalid');
  return reason === 'free' ? t('editor:placementMethodManager.priceStates.free') : '';
}

export default function PlacementMethodManager({
  methods: initialMethods,
  product,
  createMethod,
  placement,
  initialMethodId,
  sessionId,
  targetRevision,
  onClose,
  onApply,
  loadCatalog,
  currency,
  ownPrice,
  methodPrice,
}: {
  currency: string;
  loadCatalog: (signal: AbortSignal) => Promise<PlacementMethodCatalog>;
  methods: EditorMethod[];
  product?: PlacementProduct;
  /** Creates a library method (available on every product); a retry of the same name reuses `id` and `key`. */
  createMethod(input: { id: string; key: string; name: string }): Promise<EditorMethod>;
  placement: EditorPlacement;
  initialMethodId?: string;
  sessionId: string;
  targetRevision: number;
  onClose(): void;
  onApply(
    change: MethodChanges,
    choices: EditorMethod[],
    editedIds: string[],
    editedCells: { sizeId: string; methodId: string }[],
    followed: PriceTarget[],
  ): void;
  /** Whether the product has its own price here, before the changes in this window. */
  ownPrice(target: PriceTarget): boolean;
  /** The method's price, when this product can follow it. */
  methodPrice(methodId: string): string | null;
}) {
  const locale = useAdminLocale();
  const { t: translateUi, formatLocale } = locale;
  const initialState = useMemo(
    () =>
      createPlacementMethodManagerState({
        sessionId,
        productId: product?.id ?? '',
        placement,
        targetRevision,
        methods: initialMethods,
        catalogLoaded: !product,
        ...(initialMethodId ? { initialMethodId } : {}),
      }),
    [initialMethodId, initialMethods, placement, product, sessionId, targetRevision],
  );
  const [state, dispatch] = useReducer(placementMethodManagerReducer, initialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const nextCatalogRequestId = useRef(0);
  const claimedCommit = useRef(false);
  const createIdentity = useRef<{ id: string; key: string; name: string } | null>(null);
  function send(event: PlacementMethodManagerEvent) {
    const next = placementMethodManagerReducer(stateRef.current, event);
    stateRef.current = next;
    dispatch(event);
    return next;
  }
  const methods = state.methods;
  const draft = state.draft;
  const library = state.catalog.kind;
  const newName = state.createName;
  const nameError = state.nameError;
  const screen = state.screen;
  const errors = state.errors;
  const unavailableError = state.unavailableError;
  const hasInitialPriceMethod = initialState.screen.kind === 'prices';
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'enabled'>('all');
  const unavailableIds = draft.methodIds.filter((id) => !methods.some((method) => method.id === id));
  const list = useRef<HTMLDivElement>(null);
  // Enter in the name field adds the method, like the primary action. Polaris types carry no key handler.
  const nameField = useRef<HTMLElementTagNameMap['s-text-field']>(null);
  const addByEnter = useRef(() => {});
  // Before the first paint: a quick Enter counts too.
  useLayoutEffect(() => {
    const field = nameField.current;
    if (!field) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      addByEnter.current();
    };
    field.addEventListener('keydown', onKeyDown);
    return () => field.removeEventListener('keydown', onKeyDown);
  }, [screen.kind]);
  const savedScrollTop = useRef(0);
  const returnFocusMethodId = useRef<string | null>(null);
  const restoreList = useRef(false);
  const focusPriceInput = useRef<'first' | 'invalid' | null>(screen.kind === 'prices' ? 'first' : null);

  const visibleMethods = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase(formatLocale);
    return methods.filter(
      (method) =>
        (filter === 'all' || draft.methodIds.includes(method.id)) &&
        method.name.toLocaleLowerCase(formatLocale).includes(normalizedQuery),
    );
  }, [draft.methodIds, filter, methods, query]);
  const activeMethod = screen.kind === 'prices' ? methods.find((method) => method.id === screen.methodId) : undefined;
  const simpleForm = screen.kind === 'create' || (screen.kind === 'prices' && activeMethod?.pricing === 'fixed');
  const enabledCount = draft.methodIds.length;
  const emptyLibrary = library === 'ready' && methods.length === 0 && placement.methodIds.length === 0;
  const heading =
    screen.kind === 'create'
      ? translateUi('editor:placementMethodManager.addMethod')
      : screen.kind === 'prices'
        ? activeMethod?.pricing === 'fixed'
          ? translateUi('editor:placementMethodManager.fixedPriceHeading', {
              methodName: activeMethod?.name ?? translateUi('editor:placementMethodManager.methodFallback'),
            })
          : translateUi('editor:placementMethodManager.variablePriceHeading', {
              methodName: activeMethod?.name ?? translateUi('editor:placementMethodManager.methodFallback'),
            })
        : emptyLibrary
          ? translateUi('editor:placementMethodManager.noMethodsAvailable')
          : translateUi('editor:placementMethodManager.selectDecorationMethods');

  const catalogRequestId = state.catalog.kind === 'loading' ? state.catalog.requestId : null;
  useEffect(() => {
    if (!product || catalogRequestId === null) return;
    const controller = new AbortController();
    void loadCatalog(AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
      .then((catalog) => {
        if (controller.signal.aborted) return;
        send({
          type: 'catalog-loaded',
          sessionId,
          requestId: catalogRequestId,
          methods: availablePlacementMethods(product, catalog),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) send({ type: 'catalog-failed', sessionId, requestId: catalogRequestId });
      });
    return () => controller.abort();
  }, [sessionId, product?.id, catalogRequestId]);

  useLayoutEffect(() => {
    if (screen.kind === 'create') {
      const frame = requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[data-new-product-method]')?.focus(),
      );
      return () => cancelAnimationFrame(frame);
    }
    if (screen.kind === 'methods' && restoreList.current) {
      restoreList.current = false;
      const results = list.current;
      if (!results) return;
      results.scrollTop = savedScrollTop.current;
      const trigger = Array.from(results.querySelectorAll<HTMLElement>('[data-method-price-trigger]')).find(
        (element) => element.dataset.methodPriceTrigger === returnFocusMethodId.current,
      );
      (trigger ?? results.querySelector<HTMLElement>('s-checkbox'))?.focus({ preventScroll: true });
      return;
    }

    if (screen.kind !== 'prices' || !focusPriceInput.current) return;
    const focusTarget = focusPriceInput.current;
    focusPriceInput.current = null;
    const firstFrame = requestAnimationFrame(() => {
      const field =
        focusTarget === 'invalid'
          ? document.querySelector<HTMLElement>('[data-method-price-invalid="true"]')
          : document.querySelector<HTMLElement>('[data-method-price-field]');
      field?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(firstFrame);
  }, [errors, screen]);

  async function createLibraryMethod() {
    const current = stateRef.current;
    if (current.screen.kind !== 'create' || current.status !== 'open' || current.creating) return;
    if (!send({ type: 'create-requested', sessionId }).creating) return;
    const name = current.createName.trim();
    // A retry of the same name repeats the same command, so a lost response cannot add a second library method.
    const identity =
      createIdentity.current?.name === name
        ? createIdentity.current
        : { id: crypto.randomUUID(), key: crypto.randomUUID(), name };
    createIdentity.current = identity;
    let method: EditorMethod;
    try {
      method = await createMethod(identity);
    } catch {
      send({ type: 'create-failed', sessionId });
      return;
    }
    createIdentity.current = null;
    if (send({ type: 'library-method-created', sessionId, method }).creating) return;
    setQuery('');
    setFilter('all');
    focusPriceInput.current = 'first';
  }

  addByEnter.current = () => void createLibraryMethod();

  function openPrices(methodId: string) {
    if (!stateRef.current.draft.methodIds.includes(methodId)) return;
    savedScrollTop.current = list.current?.scrollTop ?? 0;
    returnFocusMethodId.current = methodId;
    focusPriceInput.current = 'first';
    send({ type: 'prices-screen-opened', sessionId, methodId });
  }

  function backToMethods() {
    restoreList.current = true;
    send({ type: 'methods-screen-selected', sessionId });
  }

  function toggleMethod(methodId: string, checked: boolean) {
    send({ type: 'method-toggled', sessionId, methodId, checked });
  }

  function updatePrice(sizeId: string, methodId: string, value: string) {
    send({ type: 'size-price-edited', sessionId, sizeId, methodId, value });
  }

  /** Whether the product has a price of its own here, with the changes in this window. */
  function hasOwnPrice(target: PriceTarget) {
    if (includesPrice(state.followedPrices, target)) return false;
    const edited =
      target.sizeId === undefined
        ? state.editedMethodIds.includes(target.methodId)
        : includesPrice(state.editedPriceCells, target);
    return edited || ownPrice(target);
  }

  /** Under a size's own price: the way back to the method's price. */
  function methodPriceRow(target: PriceTarget, sizeName: string) {
    const amount = methodPrice(target.methodId);
    if (amount === null || library === 'loading' || !hasOwnPrice(target)) return null;
    const price = priceLabel(amount, translateUi, formatLocale, currency);
    return (
      <div class="pm-manager__method-price">
        <s-link
          accessibilityLabel={translateUi('editor:placementMethodManager.useMethodPriceForSize', { price, sizeName })}
          onClick={(event) => {
            // The row goes away with its button.
            event.currentTarget
              .closest('[data-method-price]')
              ?.querySelector<HTMLElement>('[data-method-price-field]')
              ?.focus({ preventScroll: true });
            send({ type: 'method-price-used', sessionId, target, amount });
          }}
        >
          {translateUi('editor:placementMethodManager.useMethodPrice', { price })}
        </s-link>
      </div>
    );
  }

  /** One price for the whole method. An empty field follows the method's price, when there is one to follow. */
  function fixedPriceField(method: EditorMethod) {
    const inherited = methodPrice(method.id);
    const target = { methodId: method.id };
    return (
      <DecimalField
        currency={currency}
        label={translateUi('editor:placementMethodManager.pricePerPlacementPerGarment')}
        value={inherited !== null && !hasOwnPrice(target) ? '' : method.amount}
        placeholder={inherited === null ? undefined : shownPriceText(inherited, currency, formatLocale)}
        error={errors[method.id] && priceProblemText(method.amount, currency, locale)}
        details={
          inherited === null
            ? undefined
            : translateUi('editor:placementMethodManager.fixedPriceDetails', {
                price: priceLabel(inherited, translateUi, formatLocale, currency),
              })
        }
        data-method-price-field
        data-method-price-invalid={!!errors[method.id]}
        onValue={(amount) =>
          send(
            inherited !== null && !amount.trim()
              ? { type: 'method-price-used', sessionId, target, amount: inherited }
              : { type: 'fixed-price-edited', sessionId, methodId: method.id, amount },
          )
        }
      />
    );
  }

  function apply() {
    const current = stateRef.current;
    if (current.status !== 'open' || claimedCommit.current) return;
    const next = send({ type: 'apply-requested', sessionId, currency });
    if (next.status !== 'applied' || !next.applied) {
      const invalidMethodId = next.screen.kind === 'prices' ? next.screen.methodId : undefined;
      if (invalidMethodId) {
        setQuery('');
        setFilter('all');
        savedScrollTop.current = 0;
        returnFocusMethodId.current = invalidMethodId;
        focusPriceInput.current = 'invalid';
      }
      return;
    }
    claimedCommit.current = true;
    onApply(
      structuredClone(next.applied.change),
      next.applied.choices,
      next.applied.editedIds,
      next.applied.editedCells,
      next.applied.followed,
    );
    onClose();
  }

  return (
    <Dialog
      heading={heading}
      padding={simpleForm ? 'base' : 'none'}
      size={
        screen.kind === 'create'
          ? 'small-100'
          : screen.kind === 'prices'
            ? activeMethod?.pricing !== 'fixed' && draft.sizes.length > 6
              ? 'base'
              : 'small-100'
            : methods.length > 6
              ? 'large'
              : 'small-100'
      }
      onClose={onClose}
      onBack={screen.kind !== 'methods' && !hasInitialPriceMethod && !state.creating ? backToMethods : undefined}
      actions={
        screen.kind === 'create' ? (
          <s-button
            slot="primary-action"
            variant="primary"
            disabled={!newName.trim() || state.creating}
            loading={state.creating}
            onClick={() => void createLibraryMethod()}
          >
            {translateUi('editor:placementMethodManager.addMethod')}
          </s-button>
        ) : emptyLibrary ? (
          <s-button
            slot="primary-action"
            variant="primary"
            onClick={() => send({ type: 'create-screen-opened', sessionId })}
          >
            {translateUi('editor:placementMethodManager.addMethod')}
          </s-button>
        ) : (
          (methods.length > 0 || placement.methodIds.length > 0) && (
            <s-button slot="primary-action" variant="primary" disabled={library === 'loading'} onClick={apply}>
              {translateUi('editor:placementMethodManager.done')}
            </s-button>
          )
        )
      }
    >
      <div
        class={`pm-manager${simpleForm || (screen.kind === 'methods' && methods.length <= 6) || (screen.kind === 'prices' && draft.sizes.length <= 6) ? ' is-compact' : ''}${simpleForm ? ' is-form' : ''}`}
      >
        {screen.kind === 'create' ? (
          <div class="pm-manager__name-form">
            <s-text-field
              data-new-product-method
              label={translateUi('editor:placementMethodManager.methodName')}
              labelAccessibilityVisibility="exclusive"
              placeholder={translateUi('editor:placementMethodManager.methodName')}
              value={newName}
              maxLength={80}
              error={nameErrorMessage(nameError, translateUi)}
              onInput={(event) => send({ type: 'create-name-edited', sessionId, value: event.currentTarget.value })}
              ref={nameField}
              details={translateUi('editor:placementMethodManager.methodNameDetails')}
            />
          </div>
        ) : screen.kind === 'methods' ? (
          <>
            {(methods.length > 0 || unavailableIds.length > 0) && (
              <div class="pm-manager__context">
                <s-text color="subdued">
                  {translateUi('editor:placementMethodManager.forPlacement', {
                    placementName: placement.name || translateUi('editor:placementMethodManager.thisPlacement'),
                  })}
                </s-text>
                <div class="pm-manager__summary" role="status">
                  <s-text>
                    {translateUi('editor:placementMethodManager.enabledMethods', {
                      count: enabledCount,
                      formattedCount: new Intl.NumberFormat(formatLocale).format(enabledCount),
                    })}
                  </s-text>
                </div>
              </div>
            )}
            {methods.length > 6 && (
              <div class="pm-manager__controls">
                <s-search-field
                  label={translateUi('editor:placementMethodManager.searchDecorationMethods')}
                  labelAccessibilityVisibility="exclusive"
                  placeholder={translateUi('editor:placementMethodManager.searchMethods')}
                  value={query}
                  onInput={(event) => setQuery(event.currentTarget.value)}
                />
                <s-select
                  label={translateUi('editor:placementMethodManager.showMethods')}
                  labelAccessibilityVisibility="exclusive"
                  name="placement-method-filter"
                  value={filter}
                  onChange={(event) => setFilter(event.currentTarget.value as 'all' | 'enabled')}
                >
                  <s-option value="all">{translateUi('editor:placementMethodManager.allMethods')}</s-option>
                  <s-option value="enabled">
                    {translateUi('editor:placementMethodManager.enabledMethodsFilter')}
                  </s-option>
                </s-select>
              </div>
            )}
            {!emptyLibrary && library === 'ready' && (
              <div class="pm-manager__create-action">
                <s-button
                  variant="tertiary"
                  icon="plus"
                  onClick={() => send({ type: 'create-screen-opened', sessionId })}
                >
                  {translateUi('editor:placementMethodManager.addMethod')}
                </s-button>
              </div>
            )}
            <div class="pm-manager__results" ref={list} aria-busy={library === 'loading'}>
              {/* Rows appear only with the loaded catalog; the late "Add method" row would otherwise move a row under the pointer. */}
              {library === 'loading' && (
                <div class="pm-manager__empty">
                  <s-spinner accessibilityLabel={translateUi('editor:placementMethodManager.loadingMethodLibrary')} />
                </div>
              )}
              {library === 'error' && (
                <div class="pm-manager__empty">
                  <s-banner tone="critical">
                    {translateUi(
                      'editor:placementMethodManager.theMethodLibraryCouldNotBeLoadedYourPlacementIsUnchanged',
                    )}
                  </s-banner>
                  <s-button
                    variant="secondary"
                    onClick={() => {
                      const requestId = ++nextCatalogRequestId.current;
                      send({ type: 'catalog-retry-requested', sessionId, requestId });
                    }}
                  >
                    {translateUi('editor:placementMethodManager.tryAgain')}
                  </s-button>
                </div>
              )}
              {library !== 'loading' && (
                <div class="pm-manager__method-list">
                  {unavailableError && (
                    <s-banner tone="critical">
                      {translateUi('editor:placementMethodManager.methodsUnavailable')}
                    </s-banner>
                  )}
                  {unavailableIds.map((id, index) => (
                    <fieldset class="pm-manager__method" key={id}>
                      <s-checkbox
                        label={translateUi('editor:placementMethodManager.unavailableMethod', {
                          count: unavailableIds.length,
                          number: new Intl.NumberFormat(formatLocale).format(index + 1),
                        })}
                        checked
                        onChange={(event) => toggleMethod(id, event.currentTarget.checked)}
                      />
                      <s-text color="subdued">
                        {translateUi('editor:placementMethodManager.uncheckToRemoveThisMissingMethod')}
                      </s-text>
                    </fieldset>
                  ))}
                  {visibleMethods.map((method) => {
                    const enabled = draft.methodIds.includes(method.id);
                    const fixed = method.pricing === 'fixed';
                    return (
                      <fieldset
                        class={`pm-manager__method ${fixed ? 'is-fixed-method' : 'is-product-method'} ${enabled ? 'is-enabled' : ''}`}
                        key={method.id}
                        aria-label={method.name}
                      >
                        <div class="pm-manager__choice">
                          <s-checkbox
                            label={method.name}
                            checked={enabled}
                            onChange={(event) => toggleMethod(method.id, event.currentTarget.checked)}
                          />
                        </div>
                        {fixed ? (
                          <div class="pm-manager__method-facts">
                            <s-text type="strong">
                              {priceLabel(method.amount, translateUi, formatLocale, currency)}
                            </s-text>
                            {enabled && (
                              <s-button
                                variant="tertiary"
                                data-method-price-trigger={method.id}
                                accessibilityLabel={translateUi('editor:placementMethodManager.editMethodPrice', {
                                  methodName: method.name,
                                })}
                                onClick={() => openPrices(method.id)}
                              >
                                {translateUi('editor:placementMethodManager.editPrice')}
                              </s-button>
                            )}
                          </div>
                        ) : enabled ? (
                          <div class="pm-manager__product-price">
                            <div class="pm-manager__coverage">
                              <s-text color="subdued">
                                {sizeCoverage(method.id, draft.sizes, translateUi, formatLocale, currency)}
                              </s-text>
                            </div>
                            <div class="pm-manager__price-action">
                              <s-button
                                variant="tertiary"
                                data-method-price-trigger={method.id}
                                onClick={() => openPrices(method.id)}
                              >
                                {translateUi('editor:placementMethodManager.editPrices')}
                              </s-button>
                            </div>
                          </div>
                        ) : (
                          <div class="pm-manager__method-type">
                            <s-text color="subdued">{translateUi('editor:placementMethodManager.perSize')}</s-text>
                          </div>
                        )}
                      </fieldset>
                    );
                  })}
                  {visibleMethods.length === 0 &&
                    (methods.length > 0 || library === 'ready') &&
                    (methods.length === 0 ? (
                      <div class="pm-manager__empty">
                        <s-paragraph>
                          {translateUi(
                            'editor:placementMethodManager.addAMethodForThisProductOrCreateAReusableMethodInYourLibrary',
                          )}
                        </s-paragraph>
                      </div>
                    ) : (
                      <div class="pm-manager__empty">
                        <s-paragraph>
                          {translateUi('editor:placementMethodManager.noMethodsMatchTheseFilters')}
                        </s-paragraph>
                        <s-button
                          variant="tertiary"
                          onClick={() => {
                            setQuery('');
                            setFilter('all');
                          }}
                        >
                          {translateUi('editor:placementMethodManager.showAllMethods')}
                        </s-button>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </>
        ) : (
          <section
            class="pm-manager__price-screen"
            aria-label={translateUi('editor:placementMethodManager.pricesForMethod', {
              methodName: activeMethod?.name ?? translateUi('editor:placementMethodManager.methodFallback'),
            })}
          >
            {activeMethod?.pricing !== 'fixed' && (
              <div class="pm-manager__price-heading">
                <s-text color="subdued">
                  {sizeCoverage(screen.methodId, draft.sizes, translateUi, formatLocale, currency)}
                </s-text>
              </div>
            )}
            <div class={activeMethod?.pricing === 'fixed' ? 'pm-manager__price-form' : 'pm-manager__price-list'}>
              {activeMethod?.pricing === 'fixed' ? (
                fixedPriceField(activeMethod)
              ) : draft.sizes.length ? (
                draft.sizes.map((size) => {
                  const value = size.prices[screen.methodId] ?? '';
                  const key = `${size.id}:${screen.methodId}`;
                  const error = errors[key] && priceProblemText(value, currency, locale);
                  const stateReason = priceState(value, currency);
                  return (
                    <div class="pm-manager__price-row" key={size.id} data-method-price="">
                      <div class="pm-manager__size-label">
                        <s-text type="strong">
                          {size.name || translateUi('editor:placementMethodManager.unnamedSize')}
                        </s-text>
                        {stateReason && <s-text color="subdued">{priceStateMessage(stateReason, translateUi)}</s-text>}
                      </div>
                      <DecimalField
                        currency={currency}
                        label={translateUi('editor:placementMethodManager.priceForSize', {
                          sizeName: size.name || translateUi('editor:placementMethodManager.sizeFallback'),
                        })}
                        labelAccessibilityVisibility="exclusive"
                        value={value}
                        placeholder={translateUi('editor:placementMethodManager.notOffered')}
                        error={error}
                        data-method-price-field
                        data-method-price-invalid={!!error}
                        onValue={(text) => updatePrice(size.id, screen.methodId, text)}
                      />
                      {methodPriceRow(
                        { methodId: screen.methodId, sizeId: size.id },
                        size.name || translateUi('editor:placementMethodManager.sizeFallback'),
                      )}
                    </div>
                  );
                })
              ) : (
                <s-paragraph>
                  {translateUi('editor:placementMethodManager.noDecorationSizesAreAvailableForThisPlacement')}
                </s-paragraph>
              )}
              {activeMethod?.pricing !== 'fixed' && (
                <s-text color="subdued">
                  {translateUi(
                    'editor:placementMethodManager.leaveAPriceBlankToMarkTheSizeNotOfferedEnter0ToMakeItFree',
                  )}
                </s-text>
              )}
            </div>
          </section>
        )}
      </div>
    </Dialog>
  );
}
