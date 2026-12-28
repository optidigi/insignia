import { gunzipSync } from 'node:zlib';

const shopify = process.env.SYNTHETIC_SHOPIFY_URL;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === 'eu.i.posthog.com') {
    const { batch } = JSON.parse(gunzipSync(init?.body as Uint8Array).toString()) as {
      batch: { event: string; uuid: string }[];
    };
    for (const { event } of batch) console.log(JSON.stringify({ event: 'synthetic_usage', name: event }));
    return new Promise((resolve) => setTimeout(resolve, Number(process.env.SYNTHETIC_POSTHOG_MS ?? 0))).then(() =>
      Response.json({ results: Object.fromEntries(batch.map(({ uuid }) => [uuid, { result: 'ok' }])) }),
    );
  }
  if (!url.hostname.endsWith('.myshopify.com')) throw new Error('Unexpected outside request');
  return realFetch(`${shopify}${url.pathname}`, init);
};

const [limitMs, shortMs] = (process.env.SYNTHETIC_DRAIN_LIMIT ?? '').split(':').map(Number);
if (limitMs && shortMs) {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms?: number, ...args: []) =>
    realSetTimeout(run, ms === limitMs ? shortMs : ms, ...args)) as typeof setTimeout;
}
