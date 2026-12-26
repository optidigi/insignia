import { productNumber } from './product-number.ts';

type Intents = {
  invoke(
    intent: 'create:shopify/Product',
  ): Promise<{ complete: Promise<{ code: string; data?: { id?: unknown } | null }> }>;
};

/** Shopify does not document what `data` holds, so the product's number can be missing. */
export async function createShopifyProduct(): Promise<{ number: string | undefined } | undefined> {
  const intents = (window as unknown as { shopify?: { intents?: Intents } }).shopify?.intents;
  if (!intents) throw new Error('Product creation unavailable');
  const activity = await intents.invoke('create:shopify/Product');
  const result = await activity.complete;
  if (result.code !== 'ok') return undefined;
  const id = result.data?.id;
  return { number: typeof id === 'string' ? productNumber(id) : undefined };
}
