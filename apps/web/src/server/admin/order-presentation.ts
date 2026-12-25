import { currencyExponent } from '@insignia/cart-authorization';
import { OrderFulfillmentStatusSchema } from '@insignia/contracts';
import { parseShopifyMinor } from '@insignia/domain';
import { createOrderPresentationTransport, readOrderCustomized, readOrderPresentation } from '@insignia/shopify';
import type { AdminServices, OrderSummary } from './contracts.js';
import type { StaffSessions } from './staff-session.ts';

/** What the customer owes for the order now, in the currency they paid in. */
function currentTotal(value: unknown): OrderSummary['currentTotal'] {
  const money = (value as { presentmentMoney?: { amount?: unknown; currencyCode?: unknown } | null } | null | undefined)
    ?.presentmentMoney;
  const { amount, currencyCode: currency } = money ?? {};
  const exponent = typeof currency === 'string' ? currencyExponent(currency) : undefined;
  if (typeof amount !== 'string' || typeof currency !== 'string' || exponent === undefined) return undefined;
  try {
    return { minor: parseShopifyMinor(amount, exponent).toString(), currency };
  } catch {
    return undefined;
  }
}

/** Reads Shopify's order names, shipping statuses, current totals and order details for staff who may see orders; nothing is stored. */
export function createOrderPresentation({
  active,
  grant,
}: Pick<StaffSessions, 'active' | 'grant'>): Required<
  Pick<AdminServices, 'orderSummaries' | 'orderPresentation' | 'orderCustomized'>
> {
  return {
    async orderSummaries(actor, orderIds) {
      await active(actor);
      if (
        !actor.canReadOrders ||
        actor.expiresAtMs <= Date.now() ||
        orderIds.length > 100 ||
        orderIds.some((id) => !/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(id))
      )
        throw new Error('Order access unavailable');
      const online = grant(actor);
      const result = await createOrderPresentationTransport({
        shop: actor.shop,
        accessToken: online.accessToken,
      }).read<{
        nodes: ({
          id: string;
          name: unknown;
          displayFulfillmentStatus?: unknown;
          currentTotalPriceSet?: unknown;
        } | null)[];
      }>({
        ids: [...new Set(orderIds)],
      });
      await active(actor);
      grant(actor);
      if (actor.expiresAtMs <= Date.now() || !Array.isArray(result.nodes) || result.nodes.length > 100)
        throw new Error('Order access unavailable');
      const summaries: Record<string, OrderSummary> = {};
      for (const node of result.nodes) {
        if (!node) continue;
        if (!orderIds.includes(node.id) || node.id in summaries) throw new Error('Order identity mismatch');
        const fulfillmentStatus = OrderFulfillmentStatusSchema.safeParse(node.displayFulfillmentStatus).data;
        const total = currentTotal(node.currentTotalPriceSet);
        summaries[node.id] = {
          name: typeof node.name === 'string' && node.name.trim() && node.name.length <= 512 ? node.name : null,
          ...(fulfillmentStatus && { fulfillmentStatus }),
          ...(total && { currentTotal: total }),
        };
      }
      return summaries;
    },
    async orderPresentation(actor, target) {
      await active(actor);
      if (!actor.canReadOrders || actor.expiresAtMs <= Date.now()) throw new Error('Order access unavailable');
      const online = grant(actor);
      const result = await readOrderPresentation(
        createOrderPresentationTransport({ shop: actor.shop, accessToken: online.accessToken }),
        target,
      );
      await active(actor);
      grant(actor);
      if (!actor.canReadOrders || actor.expiresAtMs <= Date.now()) throw new Error('Order access unavailable');
      return result;
    },
    async orderCustomized(actor, orderId) {
      await active(actor);
      if (!actor.canReadOrders || actor.expiresAtMs <= Date.now()) throw new Error('Order access unavailable');
      const { accessToken } = grant(actor);
      return readOrderCustomized(createOrderPresentationTransport({ shop: actor.shop, accessToken }), orderId);
    },
  };
}
