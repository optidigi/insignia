import type { AdminLocaleSnapshot } from '@insignia/ui-localization/admin';
import type { BillingView } from './billing-view.js';
import { productNumber } from './product-number.ts';

/** What a page read about the plan and its products (#1332). */
export type PlanProductsView = Pick<BillingView, 'status' | 'includedProducts'>;
type Plan = NonNullable<NonNullable<BillingView['includedProducts']>['current']>;
/** The plan that leaves products out. `startsAt` is null when it is in force. */
export type LimitingPlan = Plan & { startsAt: string | null };

/** A coming plan leaves out products that customers can buy now; one with more places than the current plan doesn't. */
function comingPlan({ current, next }: NonNullable<BillingView['includedProducts']>): LimitingPlan | null {
  return next && next.outside > 0 && (!current || next.places < current.places) ? next : null;
}

/** The plan to choose products for: a smaller one that is coming, else the current one. Null when everything fits. */
export function limitingPlan(view: PlanProductsView | null): LimitingPlan | null {
  const included = view?.includedProducts;
  if (!included) return null;
  const { current } = included;
  return comingPlan(included) ?? (current && current.outside > 0 ? { ...current, startsAt: null } : null);
}

/** Everything about the one message on Home and Products, or null when there is nothing to say. Once the plan is in
 * force the store owner's choice ends it, until a chosen product is deleted in Shopify or its
 * customization is taken off. */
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

/** Whether customers can buy this published product, now and when a smaller plan starts. Null: nothing to say. */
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

/** The day a plan starts, without the year: it is never more than one billing period away. */
export function planStartDay(startsAt: string, view: PlanProductsView | null, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    timeZone: view?.includedProducts?.timeZone ?? 'UTC',
  }).format(new Date(startsAt));
}

/** Under "Product limit reached": every place is used. Without the number, only what to do. */
export function planUsedText(places: number | undefined, t: AdminLocaleSnapshot['t']): string {
  return places === undefined
    ? t('products:planProducts.publishMore')
    : t('products:planProducts.used', { count: places, used: String(places) });
}
