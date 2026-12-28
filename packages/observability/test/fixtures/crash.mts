/** Crashes as told, with a receiver in place of PostHog that prints what it gets. */
import { gunzipSync } from 'node:zlib';
import { createUsageTracking, reportProcessErrors } from '../../dist/index.js';

const [how, answer] = process.argv.slice(2);
const usage = createUsageTracking({
  env: { POSTHOG_PROJECT_KEY: how === 'off' ? '' : 'phc_test' },
  store: () => {
    throw new Error('no store is known');
  },
  logger: { warn: () => {} },
  fetch: async (_url, request) => {
    if (answer === 'never') await new Promise(() => {});
    console.log(gunzipSync(request.body as unknown as Uint8Array).toString());
    return Response.json({ results: {} });
  },
});
reportProcessErrors(usage, 'worker');
setInterval(() => {}, 1000);
class OrderFault extends Error {}
if (how === 'rejection') void Promise.reject(new OrderFault('jan@example.com'));
else
  setTimeout(() => {
    throw new OrderFault('jan@example.com');
  });
