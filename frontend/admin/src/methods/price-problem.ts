import type { useAdminLocale } from '../shared/admin-i18n.js';
import { priceProblem } from './method-workflow-prices.mts';

/** What is wrong with a stored price, in words; undefined when it is a price. */
export function priceProblemText(
  value: string,
  currency: string,
  { t, formatLocale }: Pick<ReturnType<typeof useAdminLocale>, 't' | 'formatLocale'>,
): string | undefined {
  const problem = priceProblem(value, currency, formatLocale);
  if (!problem) return;
  // The translator refuses a parameter that its text does not name.
  if (problem.kind === 'two-meanings') {
    const { enteredPrice, formattedWhole, formattedDecimal } = problem;
    return t('admin-shell:priceField.twoMeanings', { enteredPrice, formattedWhole, formattedDecimal });
  }
  const { formattedMaximum } = problem;
  return problem.kind === 'range'
    ? t('admin-shell:priceField.range', {
        formattedMaximum,
        formattedDecimals: new Intl.NumberFormat(formatLocale).format(problem.decimals),
      })
    : t('admin-shell:priceField.wholeRange', { formattedMaximum });
}
