/** Inheritance belongs to mutable drafts, never published revisions. */
export type MethodField = { source: 'catalog' | 'product'; value: string };
export type MethodReview = {
  /** `unassigned` is a legacy stored reason only. */
  reason: 'unassigned' | 'deleted';
  catalogVersion: string;
  decision: 'pending' | 'keep';
  assignmentKey?: string;
};
export type MethodDraftBinding = {
  catalogMethodId: string;
  observedVersion: string;
  name: MethodField;
  explanation: MethodField;
  translations: Record<string, { name?: MethodField; explanation?: MethodField }>;
  prices: Record<string, MethodField>;
  review: MethodReview | null;
};
type CurrentMethod = {
  configuration: {
    id: string;
    name: string;
    explanation: string;
    pricing: 'fixed' | 'product';
    amount: string;
    translations?: Record<string, { name?: string; explanation?: string }>;
  };
  version: string;
};
/** Whether a new price of the method reaches the product, or with a price per size the size of `priceKey`. */
export function followsMethodPrice(
  pricing: 'fixed' | 'product',
  binding: Pick<MethodDraftBinding, 'prices'> | undefined,
  priceKey: string,
): boolean {
  if (!binding) return false;
  return pricing === 'fixed'
    ? binding.prices.default?.source !== 'product'
    : binding.prices[priceKey]?.source === 'catalog';
}
const inherited = (field: MethodField, value: string): MethodField => ({
  source: field.source,
  value: field.source === 'catalog' ? value : field.value,
});

/** Every live library Method is available on every product, so only deletion asks for a keep/remove review.
 * A legacy `unassigned` review resolves once its Method is live. */
export function reconcileMethodBinding(
  previous: MethodDraftBinding,
  current: CurrentMethod | null,
  updatePrices = true,
): MethodDraftBinding {
  // A kept copy of a deleted Method stays independent, even if its UUID is later reused.
  const deleted = previous.review?.reason === 'deleted' ? previous.review : null;
  if (deleted) current = null;
  if (current && current.configuration.id !== previous.catalogMethodId)
    throw new Error('Method catalog identity mismatch');
  const value = current?.configuration;
  const version = current?.version ?? previous.observedVersion;
  const review: MethodReview | null = current
    ? null
    : deleted
      ? { ...deleted }
      : { reason: 'deleted', catalogVersion: version, decision: 'pending' };
  const resolvedName = inherited(previous.name, value?.name ?? previous.name.value);
  const resolvedExplanation = inherited(previous.explanation, value?.explanation ?? previous.explanation.value);
  const translations: MethodDraftBinding['translations'] = Object.fromEntries(
    Object.entries(previous.translations).map(([locale, fields]) => [
      locale,
      {
        ...(fields.name
          ? {
              name: inherited(
                fields.name,
                value ? (value.translations?.[locale]?.name ?? resolvedName.value) : fields.name.value,
              ),
            }
          : {}),
        ...(fields.explanation
          ? {
              explanation: inherited(
                fields.explanation,
                value
                  ? (value.translations?.[locale]?.explanation ?? resolvedExplanation.value)
                  : fields.explanation.value,
              ),
            }
          : {}),
      },
    ]),
  );
  if (value)
    for (const [locale, fields] of Object.entries(value.translations ?? {})) {
      const prior = translations[locale] ?? {};
      translations[locale] = {
        ...prior,
        ...(fields.name !== undefined && !prior.name ? { name: { source: 'catalog', value: fields.name } } : {}),
        ...(fields.explanation !== undefined && !prior.explanation
          ? { explanation: { source: 'catalog', value: fields.explanation } }
          : {}),
      };
    }
  return {
    catalogMethodId: previous.catalogMethodId,
    observedVersion: version,
    name: resolvedName,
    explanation: resolvedExplanation,
    translations,
    prices: Object.fromEntries(
      Object.entries(previous.prices).map(([key, field]) => [
        key,
        inherited(field, value && updatePrices ? (value.pricing === 'fixed' ? value.amount : '') : field.value),
      ]),
    ),
    review,
  };
}
