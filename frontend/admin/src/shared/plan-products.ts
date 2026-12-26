import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import type { BillingView } from './billing-view.js';
import { productNumber } from './product-number.ts';

export type PlanProductsView = Pick<BillingView, 'status' | 'includedProducts' | 'timeZone'>;
type Plan = NonNullable<NonNullable<BillingView['includedProducts']>['current']>;
export type LimitingPlan = Plan & { startsAt: string | null };

/** A coming plan with more places than the current one leaves nothing out. */
function comingPlan({ current, next }: NonNullable<BillingView['includedProducts']>): LimitingPlan | null {
  return next && next.outside > 0 && (!current || next.places < current.places) ? next : null;
}

export function limitingPlan(view: PlanProductsView | null): LimitingPlan | null {
  const included = view?.includedProducts;
  if (!included) return null;
  const { current } = included;
  return comingPlan(included) ?? (current && current.outside > 0 ? { ...current, startsAt: null } : null);
}

export function planProductsMessage(
  view: PlanProductsView | null,
): { kind: 'no-plan'; published: number } | { kind: 'limit'; plan: LimitingPlan } | null {
  const included = view?.includedProducts;
  if (!included) return null;
  if (view.status === 'inactive')
    return included.published > 0 ? { kind: 'no-plan', published: included.published } : null;
  const plan = limitingPlan(view);
  return plan && (plan.startsAt || !plan.chosen || plan.deleted) ? { kind: 'limit', plan } : null;
}

export function planProductState(
  view: PlanProductsView | null,
  productId: string,
): 'not-for-sale' | 'stays' | { until: string } | null {
  const included = view?.includedProducts;
  const number = productNumber(productId);
  if (!included || !number) return null;
  if (view.status === 'inactive' || (included.current && !included.current.productIds.includes(number)))
    return 'not-for-sale';
  const coming = comingPlan(included);
  if (!coming?.startsAt) return null;
  return coming.productIds.includes(number) ? 'stays' : { until: coming.startsAt };
}

/** No year: it is never more than one billing period away. */
export function planStartDay(startsAt: string, view: PlanProductsView | null, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    timeZone: view?.timeZone ?? 'UTC',
  }).format(new Date(startsAt));
}

export function planUsedText(places: number | undefined, t: AdminLocaleSnapshot['t']): string {
  return places === undefined
    ? t('products:planProducts.publishMore')
    : t('products:planProducts.used', { count: places, used: String(places) });
}
