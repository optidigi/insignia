import { createOrderPresentationTransport, readOrderPresentation } from '@insignia/shopify';
import type { AdminServices } from './contracts.js';
import type { StaffSessions } from './staff-session.ts';

/** Reads Shopify's order names and order details for staff who may see orders; nothing is stored. */
export function createOrderPresentation({
  active,
  grant,
}: Pick<StaffSessions, 'active' | 'grant'>): Required<Pick<AdminServices, 'orderNames' | 'orderPresentation'>> {
  return {
    async orderNames(actor, orderIds) {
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
      }).read<{ nodes: ({ id: string; name: unknown } | null)[] }>({ ids: [...new Set(orderIds)] });
      await active(actor);
      grant(actor);
      if (actor.expiresAtMs <= Date.now() || !Array.isArray(result.nodes) || result.nodes.length > 100)
        throw new Error('Order access unavailable');
      const names: Record<string, string | null> = {};
      for (const node of result.nodes) {
        if (!node) continue;
        if (!orderIds.includes(node.id) || node.id in names) throw new Error('Order identity mismatch');
        names[node.id] =
          typeof node.name === 'string' && node.name.trim() && node.name.length <= 512 ? node.name : null;
      }
      return names;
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
  };
}
