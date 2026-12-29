/** Shopify's HTTP answer when the store itself is out of use, and the code that we keep of it. */
export const STORE_STOPS = {
  402: 'STORE_FROZEN',
  403: 'STORE_BLOCKED',
  404: 'STORE_CLOSED',
  423: 'STORE_LOCKED',
} as const;
export type StoreStopStatus = keyof typeof STORE_STOPS;
export type StoreStop = (typeof STORE_STOPS)[StoreStopStatus];
