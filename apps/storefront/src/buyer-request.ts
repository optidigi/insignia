import { proxyBasePattern } from './buyer-session.ts';

export type BuyerConfigContext = {
  proxyBase: string;
  productId: string;
  country?: string;
  marketId?: string;
  companyLocationId?: string;
};

export function buyerRequestOptions(signal?: AbortSignal) {
  return {
    // Shopify's storefront access gate needs its same-origin cookie.
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    headers: { Accept: 'application/json' },
  } satisfies RequestInit;
}

export async function fetchBuyerConfig(
  { proxyBase, productId, country, marketId, companyLocationId }: BuyerConfigContext,
  signal?: AbortSignal,
  fetchImpl = fetch,
): Promise<Response> {
  if (!proxyBasePattern.test(proxyBase) || !/^[1-9][0-9]{0,19}$/.test(productId))
    throw new Error('Buyer configuration unavailable');
  const params = new URLSearchParams({ productId });
  if (country && /^[A-Z]{2}$/.test(country)) params.set('country', country);
  if (marketId !== undefined) params.set('marketId', marketId);
  if (companyLocationId) params.set('company', '1');
  return fetchImpl(`${proxyBase}/v1/config?${params}`, buyerRequestOptions(signal));
}
