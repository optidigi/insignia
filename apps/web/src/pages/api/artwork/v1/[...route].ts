import type { APIRoute } from 'astro';
import { handleBuyerRequest } from '../../../../server/buyer/http.ts';
import { buyerServices } from '../../../../server/buyer/runtime.ts';

/** Served behind the artwork App Proxy upstream. */
export const ALL: APIRoute = async ({ request, params }) =>
  handleBuyerRequest(request, await buyerServices(), params.route ?? '');
