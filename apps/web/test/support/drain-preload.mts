const shopify = process.env.SYNTHETIC_SHOPIFY_URL;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!url.hostname.endsWith('.myshopify.com')) throw new Error('Unexpected outside request');
  return realFetch(`${shopify}${url.pathname}`, init);
};

const [limitMs, shortMs] = (process.env.SYNTHETIC_DRAIN_LIMIT ?? '').split(':').map(Number);
if (limitMs && shortMs) {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms?: number, ...args: []) =>
    realSetTimeout(run, ms === limitMs ? shortMs : ms, ...args)) as typeof setTimeout;
}
