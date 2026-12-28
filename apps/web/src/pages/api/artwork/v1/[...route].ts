import type { APIRoute } from 'astro';
import { handleBuyerRequest } from '../../../../server/buyer/http.ts';
import { buyerServices } from '../../../../server/buyer/runtime.ts';
import { withDesignerUsage } from '../../../../server/buyer/usage-http.ts';
import { webUsage } from '../../../../server/usage.ts';

/** Served behind the artwork App Proxy upstream. */
export const ALL: APIRoute = async ({ request, params }) => {
  const route = params.route ?? '';
  return withDesignerUsage(route, await handleBuyerRequest(request, await buyerServices(), route), webUsage);
};
