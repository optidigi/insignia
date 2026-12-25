import { handlePurchaseRequest, type PurchaseHttpServices } from './http.ts';

/** Shopify runs the card's code on this origin; no other route answers another origin. */
const CARD_ORIGIN = 'https://extensions.shopifycdn.com';
/** The card on Shopify's order page. A preflight carries no token, so it is answered before anything is read. */
export async function handleOrderCardRequest(
  request: Request,
  services: () => Promise<PurchaseHttpServices | undefined>,
  orderId: string,
): Promise<Response> {
  const response =
    request.method === 'OPTIONS'
      ? new Response(null, {
          status: 204,
          headers: { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Authorization' },
        })
      : await handlePurchaseRequest(request, await services(), `order-card/${orderId}`);
  response.headers.set('Access-Control-Allow-Origin', CARD_ORIGIN);
  return response;
}
