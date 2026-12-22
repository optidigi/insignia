type Intents = { invoke(intent: 'create:shopify/Product'): Promise<{ complete: Promise<{ code: string }> }> };

/** Opens Shopify's product creation over the app. True once a product was created; throws if it cannot open. */
export async function createShopifyProduct(): Promise<boolean> {
  const intents = (window as unknown as { shopify?: { intents?: Intents } }).shopify?.intents;
  if (!intents) throw new Error('Product creation unavailable');
  const activity = await intents.invoke('create:shopify/Product');
  return (await activity.complete).code === 'ok';
}
