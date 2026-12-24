/** The one message on Home and Products when a plan leaves out products, or when there is no plan (#1332). */
import { useAdminLocale } from '../shared/admin-i18n.js';
import type { BillingView } from '../shared/billing-view.js';
import { planProductsMessage, planStartDay } from '../shared/plan-products.ts';
import { planPageUrl } from '../shared/plan-prompt.ts';

export default function PlanProductsMessage({ view, onChoose }: { view: BillingView | null; onChoose(): void }) {
  const { t, formatLocale } = useAdminLocale();
  const message = planProductsMessage(view);
  if (!message) return null;
  const planPage = planPageUrl(view?.managementUrl);
  const plans = planPage ? { href: planPage, target: '_top' as const } : { href: '/admin/settings/billing' };
  if (message.kind === 'no-plan')
    return (
      <s-banner
        tone="warning"
        data-plan-products="no-plan"
        heading={t('products:planProducts.noPlanHeading', { count: message.published })}
      >
        <s-stack gap="base">
          <s-paragraph>{t('products:planProducts.noPlan')}</s-paragraph>
          <s-stack direction="inline">
            <s-button variant="primary" {...plans}>
              {t('home:notice.planRestriction.choosePlan')}
            </s-button>
          </s-stack>
        </s-stack>
      </s-banner>
    );
  const { startsAt, places, outside, chosen } = message.plan;
  const canChoose = view?.includedProducts?.canChoose === true;
  const count = { count: places };
  const selection = chosen
    ? canChoose
      ? null
      : t('products:planProducts.ownerOnly')
    : t(canChoose ? 'products:planProducts.bestSellers' : 'products:planProducts.bestSellersStaff', count);
  return (
    <s-banner
      tone="warning"
      data-plan-products="limit"
      heading={
        startsAt
          ? t('products:planProducts.fromHeading', {
              count: outside,
              date: planStartDay(startsAt, view, formatLocale),
            })
          : t('products:planProducts.heading', { count: outside })
      }
    >
      <s-stack gap="base">
        <s-paragraph>
          {t(startsAt ? 'products:planProducts.newPlan' : 'products:planProducts.plan', count)}
          {selection && ` ${selection}`}
        </s-paragraph>
        <s-stack direction="inline" gap="small" alignItems="center">
          {canChoose && (
            <s-button variant="primary" onClick={onChoose}>
              {t('products:planProducts.choose')}
            </s-button>
          )}
          <s-button variant={canChoose ? 'tertiary' : 'secondary'} {...plans}>
            {t('products:planProducts.seePlans')}
          </s-button>
        </s-stack>
      </s-stack>
    </s-banner>
  );
}
