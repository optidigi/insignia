/** The decoration methods offered at one placement, with their prices. */
import type { EditorMethod } from '@insignia/contracts';
import { DecimalField } from '../components/DecimalField.tsx';
import { formatPrice, parsePrice, priceIn } from '../methods/method-workflow-prices.mts';
import { priceProblemText } from '../methods/price-problem.ts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { type EditorPlacement, type PlacementProduct, placementSetupIssue } from './placement-workflow-model.mts';

type MethodSettings = Pick<EditorPlacement, 'methodIds' | 'sizes'>;

/** Up to six methods are edited in place; a longer list is summarized here and edited in the Method manager. */
export default function PlacementMethodSettings({
  product,
  placement,
  settings,
  currency,
  expandedMethodIds,
  onExpandedMethodIds,
  fieldError,
  onChange,
  onPriceEdited,
  onManage,
}: {
  product: PlacementProduct;
  placement: EditorPlacement;
  /** What the rows show: the placement's own settings, or the Method manager's copy while that is open. */
  settings: MethodSettings;
  currency: string;
  /** Kept by the editor so opened price lists stay open when another placement is selected. */
  expandedMethodIds: string[];
  onExpandedMethodIds(change: (current: string[]) => string[]): void;
  fieldError(path: string): string | undefined;
  onChange(change: Partial<MethodSettings>): void;
  onPriceEdited(sizeId: string, methodId: string, amount: string): void;
  onManage(methodId?: string): void;
}) {
  const locale = useAdminLocale();
  const { t: translateUi, formatLocale } = locale;
  const { methods } = product;
  const enabledMethods = methods.filter((method) => placement.methodIds.includes(method.id));
  function fixedPrice(method: EditorMethod) {
    const price = parsePrice(method.amount, currency);
    return price.kind === 'valid'
      ? formatPrice(price.minor, formatLocale, currency)
      : translateUi('editor:placementWorkflowPreview.priceUnavailable');
  }
  return (
    <section class="placement-property-section" data-placement-methods>
      <div class="placement-section-label">
        <s-heading>{translateUi('editor:placementWorkflowPreview.decorationMethods')}</s-heading>
        <s-button
          variant="tertiary"
          accessibilityLabel={translateUi(
            methods.length
              ? 'editor:placementWorkflowPreview.manageMethods'
              : 'editor:placementWorkflowPreview.chooseMethods',
          )}
          onClick={() => onManage()}
        >
          {translateUi(
            methods.length ? 'editor:placementWorkflowPreview.manage' : 'editor:placementWorkflowPreview.chooseMethods',
          )}
        </s-button>
      </div>
      <s-text color="subdued">
        {translateUi(
          methods.length > 6
            ? 'editor:placementWorkflowPreview.pricesPerItemAtPlacement'
            : 'editor:placementWorkflowPreview.chooseCustomerOptionsForPlacement',
        )}
      </s-text>
      {!methods.length && (
        <s-paragraph>
          {translateUi(
            'editor:placementWorkflowPreview.noDecorationMethodsSelectedChooseAMethodFromYourLibraryToOfferThisPlacement',
          )}
        </s-paragraph>
      )}
      {methods.length > 6 ? (
        <div class="placement-method-summary">
          <s-stack direction="inline">
            <s-badge>
              {translateUi('editor:placementWorkflowPreview.enabledMethodCount', {
                count: enabledMethods.length,
                formattedCount: new Intl.NumberFormat(formatLocale).format(enabledMethods.length),
              })}
            </s-badge>
          </s-stack>
          {!!enabledMethods.length && (
            <ul>
              {enabledMethods.slice(0, 3).map((method) => (
                <li key={method.id}>
                  <span class="placement-method-summary-name">{method.name}</span>
                  {method.pricing === 'fixed' ? (
                    <s-button
                      variant="tertiary"
                      icon="edit"
                      accessibilityLabel={translateUi('editor:placementWorkflowPreview.editMethodPrice', {
                        methodName: method.name,
                      })}
                      onClick={() => onManage(method.id)}
                    >
                      {fixedPrice(method)}
                    </s-button>
                  ) : (
                    <s-button
                      variant="tertiary"
                      accessibilityLabel={translateUi('editor:placementWorkflowPreview.editMethodPrices', {
                        methodName: method.name,
                      })}
                      onClick={() => onManage(method.id)}
                    >
                      {(() => {
                        const priced = placement.sizes.filter(
                          (size) => parsePrice(size.prices[method.id] ?? '', currency).kind === 'valid',
                        ).length;
                        return translateUi('editor:placementWorkflowPreview.pricedSizeCount', {
                          count: placement.sizes.length,
                          formattedPricedCount: new Intl.NumberFormat(formatLocale).format(priced),
                          formattedTotalCount: new Intl.NumberFormat(formatLocale).format(placement.sizes.length),
                        });
                      })()}
                    </s-button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {enabledMethods.length > 3 && (
            <s-text color="subdued">
              {translateUi('editor:placementWorkflowPreview.moreEnabledMethods', {
                count: enabledMethods.length - 3,
                formattedCount: new Intl.NumberFormat(formatLocale).format(enabledMethods.length - 3),
              })}
            </s-text>
          )}
        </div>
      ) : (
        <div class="placement-method-editor-results">
          <div class={`placement-method-list ${settings.sizes.length > 6 ? 'has-many-sizes' : ''}`}>
            {methods.map((method) => (
              <fieldset
                class={`placement-method ${method.pricing === 'product' ? 'is-product-method' : ''}`}
                aria-label={method.name}
                key={method.id}
              >
                <s-checkbox
                  label={method.name}
                  checked={settings.methodIds.includes(method.id)}
                  onChange={(event) =>
                    onChange({
                      methodIds: event.currentTarget.checked
                        ? [...settings.methodIds, method.id]
                        : settings.methodIds.filter((id) => id !== method.id),
                    })
                  }
                />
                {method.pricing === 'fixed' ? (
                  <div class="placement-method-price">
                    <s-text color="subdued">{translateUi('editor:placementWorkflowPreview.perLocationPerItem')}</s-text>
                    <s-button
                      variant="tertiary"
                      icon="edit"
                      accessibilityLabel={translateUi('editor:placementWorkflowPreview.editMethodPrice', {
                        methodName: method.name,
                      })}
                      disabled={!settings.methodIds.includes(method.id)}
                      onClick={() => onManage(method.id)}
                    >
                      {fixedPrice(method)}
                    </s-button>
                  </div>
                ) : settings.methodIds.includes(method.id) ? (
                  <details
                    class="placement-method-size-prices"
                    open={settings.sizes.length <= 6 || expandedMethodIds.includes(method.id)}
                    onToggle={(event) => {
                      const open = event.currentTarget.open;
                      onExpandedMethodIds((current) =>
                        open
                          ? current.includes(method.id)
                            ? current
                            : [...current, method.id]
                          : current.filter((id) => id !== method.id),
                      );
                    }}
                  >
                    <summary>{translateUi('editor:placementWorkflowPreview.sizePrices')}</summary>
                    <div class="placement-method-prices">
                      {settings.sizes.map((size) => (
                        <div class="placement-price-row" key={size.id}>
                          <span>{size.name || translateUi('editor:placementWorkflowPreview.unnamedSize')}</span>
                          {/* Polaris money and number fields are number inputs, which discard a typed comma. */}
                          <DecimalField
                            currency={currency}
                            label={translateUi('editor:placementWorkflowPreview.priceForSize', {
                              sizeName: size.name || translateUi('editor:placementWorkflowPreview.unnamedSize'),
                            })}
                            labelAccessibilityVisibility="exclusive"
                            value={size.prices[method.id] ?? ''}
                            placeholder={translateUi('editor:placementWorkflowPreview.notOffered')}
                            error={
                              fieldError(`sizes.${size.id}.prices.${method.id}`) &&
                              (priceProblemText(size.prices[method.id] ?? '', currency, locale) ??
                                fieldError(`sizes.${size.id}.prices.${method.id}`))
                            }
                            data-field-invalid={!!fieldError(`sizes.${size.id}.prices.${method.id}`)}
                            onValue={(text) => {
                              onPriceEdited(size.id, method.id, text);
                              onChange({
                                sizes: settings.sizes.map((entry) =>
                                  entry.id === size.id
                                    ? {
                                        ...entry,
                                        prices: { ...entry.prices, [method.id]: text },
                                      }
                                    : entry,
                                ),
                              });
                            }}
                          />
                        </div>
                      ))}
                      <s-text color="subdued">
                        {translateUi(
                          'editor:placementWorkflowPreview.perItemAtThisPlacementLeaveBlankToExcludeASizeEnter0ForFree',
                        )}
                      </s-text>
                    </div>
                  </details>
                ) : (
                  <span class="placement-method-type">
                    <s-text color="subdued">
                      {translateUi('editor:placementWorkflowPreview.setPricesForEachSize')}
                    </s-text>
                  </span>
                )}
              </fieldset>
            ))}
          </div>
        </div>
      )}
      {!!methods.length && (
        <s-text color="subdued">{translateUi('editor:placementWorkflowPreview.pricesInStoreCurrency')}</s-text>
      )}
      {placementSetupIssue(product, placement, priceIn(currency)) === 'price-required' && (
        <s-text color="subdued">{translateUi('editor:placementValidation.errors.priceRequired')}</s-text>
      )}
      {!!methods.length && !placement.methodIds.length && (
        <s-text color="subdued">
          {translateUi('editor:placementWorkflowPreview.chooseAMethodBeforeOfferingThisPlacement')}
        </s-text>
      )}
    </section>
  );
}
