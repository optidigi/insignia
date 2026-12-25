import type { APIRoute } from 'astro';
import { handleOrderCardRequest } from '../../../../../server/purchase/order-card-http.ts';
import { purchaseServices } from '../../../../../server/purchase/runtime.ts';

const handler: APIRoute = ({ request, params }) =>
  handleOrderCardRequest(request, purchaseServices, params.orderId ?? '');
export const GET = handler;
export const OPTIONS = handler;
